import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { ArrowLeft, Loader2, AlertTriangle, FileOutput, RefreshCw } from "lucide-react";
import { getReport, getLineItems, getRecommendation, retryReport } from "../api/client.js";
import ReportView from "../components/ReportView.jsx";

const ACTIVE_STATUSES = new Set(["uploaded", "parsing"]);

function formatMonth(ym) {
  if (!ym) return "—";
  const [year, month] = ym.split("-");
  return new Date(Number(year), Number(month) - 1, 1).toLocaleDateString(undefined, { year: "numeric", month: "long" });
}

/** Dominant AWS resource region by $ value (compute line items only — a bill's region headers
 *  also cover dozens of near-zero cross-region data-transfer destinations that have nothing to
 *  do with where the customer's resources actually run). Used only as a fallback below; the
 *  header's primary "Region" is the invoicing entity's region (e.g. "EMEA"), not this. */
function dominantResourceRegion(lineItems) {
  const totals = new Map();
  for (const li of lineItems) {
    if (li.category !== "compute") continue;
    const region = li.region || "Unspecified";
    totals.set(region, (totals.get(region) || 0) + Number(li.onDemandCost || 0));
  }
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  return sorted.length > 0 ? sorted[0][0] : null;
}

export default function ReportDetail() {
  const { id } = useParams();
  const [report, setReport] = useState(null);
  const [lineItems, setLineItems] = useState([]);
  const [recommendation, setRecommendation] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reparsing, setReparsing] = useState(false);

  async function reparse() {
    if (
      !window.confirm(
        "Re-parse this bill? This runs Amazon Textract and the pricing lookups again and replaces the current line items and recommendation (the 1-Yr/3-Yr discount % goes back to the default)."
      )
    )
      return;
    setReparsing(true);
    try {
      setReport(await retryReport(id)); // status becomes "uploaded"; the polling effect takes over
    } catch (err) {
      setError(err.message);
    } finally {
      setReparsing(false);
    }
  }

  async function load() {
    try {
      const r = await getReport(id);
      setReport(r);
      if (r.status === "parsed") {
        const [li, rec] = await Promise.all([getLineItems(id), getRecommendation(id)]);
        setLineItems(li);
        setRecommendation(rec);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!report || !ACTIVE_STATUSES.has(report.status)) return;
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report?.status]);

  if (loading) return <div className="page"><div className="empty-state">Loading…</div></div>;
  if (error) return <div className="page"><div className="form-error">{error}</div></div>;
  if (!report) return <div className="page"><div className="empty-state">Report not found.</div></div>;

  return (
    <div className="page">
      <Link to="/reports" className="back-link no-print">
        <ArrowLeft size={14} /> Back to Your Reports
      </Link>

      <div className="rd-header no-print">
        <div>
          <h1>{report.clientName}</h1>
          <p className="muted">
            Billing month: {formatMonth(report.billingMonth)}
            {report.status === "parsed" && lineItems.length > 0 && (
              <> &middot; Region: {report.billingEntityRegion || dominantResourceRegion(lineItems) || "—"}</>
            )}{" "}
            &middot; Uploaded{" "}
            {new Date(report.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}
          </p>
        </div>
        <div className="actions">
          <a href={report.fileUrl} target="_blank" rel="noreferrer" className="btn btn-o">
            View original bill
          </a>
          {(report.status === "parsed" || report.status === "failed") && (
            <button className="btn btn-o" onClick={reparse} disabled={reparsing} title="Re-run Textract and pricing for this bill">
              <RefreshCw size={14} /> {reparsing ? "Starting…" : "Reparse"}
            </button>
          )}
          {report.status === "parsed" && (
            <button className="btn btn-p" onClick={() => window.print()}>
              <FileOutput size={14} /> Generate Report (PDF)
            </button>
          )}
        </div>
      </div>

      <div className="print-only-header">
        <h1>{report.clientName} — Customer Savings Report</h1>
        <p>Billing month: {formatMonth(report.billingMonth)}</p>
      </div>

      {ACTIVE_STATUSES.has(report.status) && <ProcessingState status={report.status} />}
      {report.status === "failed" && <FailedState message={report.parseError} />}
      {report.status === "parsed" && (
        <ReportView
          reportId={id}
          report={report}
          lineItems={lineItems}
          recommendation={recommendation}
          onRecommendationUpdated={setRecommendation}
        />
      )}
    </div>
  );
}

function ProcessingState({ status }) {
  return (
    <div className="empty-state processing">
      <Loader2 size={28} className="spin" />
      <p>
        {status === "uploaded"
          ? "Waiting to start parsing…"
          : "Parsing with Amazon Textract and pricing with the AWS Pricing API — this takes about a minute for a multi-page bill."}
      </p>
      <p className="muted">This page refreshes automatically — no need to reload.</p>
    </div>
  );
}

function FailedState({ message }) {
  return (
    <div className="alert alert-r">
      <AlertTriangle size={18} className="alert-icon" />
      <div className="alert-text">
        <strong>Parsing failed.</strong> {message || "Unknown error."}
      </div>
    </div>
  );
}
