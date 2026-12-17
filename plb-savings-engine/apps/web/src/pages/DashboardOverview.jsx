import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, FileText } from "lucide-react";
import { listReports, getRecommendation } from "../api/client.js";

function money(n) {
  if (n == null) return "—";
  return `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default function DashboardOverview() {
  const navigate = useNavigate();
  const [reports, setReports] = useState([]);
  const [totals, setTotals] = useState({ onDemand: 0, savings: 0, clients: 0 });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function load() {
      const list = await listReports();
      setReports(list);

      const parsed = list.filter((r) => r.status === "parsed");
      const recs = await Promise.all(parsed.map((r) => getRecommendation(r.id).catch(() => null)));
      const onDemand = recs.reduce((s, rec) => s + (rec?.items || []).reduce((s2, i) => s2 + Number(i.onDemandCost || 0), 0), 0);
      const savings = recs.reduce((s, rec) => s + (rec?.items || []).reduce((s2, i) => s2 + Number(i.projectedSavings || 0), 0), 0);
      const clients = new Set(list.map((r) => r.clientName)).size;
      setTotals({ onDemand, savings, clients });
      setLoading(false);
    }
    load().catch(() => setLoading(false));
  }, []);

  const byStatus = reports.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});

  return (
    <div className="page">
      <div className="content-header">
        <div>
          <h1>Dashboard</h1>
          <p className="muted">Overview across every billing report you've uploaded.</p>
        </div>
      </div>

      <div className="fg" style={{ marginBottom: 20 }}>
        <div className="fc f1">
          <div className="fn">Total Reports</div>
          <div className="fv">{reports.length}</div>
          <div className="fd">{byStatus.parsed || 0} parsed &middot; {(byStatus.parsing || 0) + (byStatus.uploaded || 0)} in progress</div>
        </div>
        <div className="fc f1">
          <div className="fn">Clients Covered</div>
          <div className="fv">{totals.clients}</div>
          <div className="fd">Distinct client names across reports</div>
        </div>
        <div className="fc f1">
          <div className="fn">Compute Spend Reviewed</div>
          <div className="fv">{loading ? "…" : money(totals.onDemand)}</div>
          <div className="fd">Across all parsed reports</div>
        </div>
        <div className="fc f1">
          <div className="fn">Net Savings Identified</div>
          <div className="fv" style={{ color: "#15803d" }}>{loading ? "…" : money(totals.savings)}</div>
          <div className="fd">Sum of recommended RI/SP savings</div>
        </div>
      </div>

      <div className="tw">
        <div className="tt">
          Recent Reports
          <button className="btn btn-o" onClick={() => navigate("/reports")}>
            View all <ArrowRight size={14} />
          </button>
        </div>
        {reports.length === 0 ? (
          <div className="empty-state">
            <FileText size={28} />
            <p>No reports yet.</p>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Client</th>
                <th>Status</th>
                <th>Uploaded</th>
              </tr>
            </thead>
            <tbody>
              {reports.slice(0, 5).map((r) => (
                <tr key={r.id} className="clickable-row" onClick={() => navigate(`/reports/${r.id}`)}>
                  <td className="i">{r.clientName}</td>
                  <td>
                    <span className={`pill ${{ uploaded: "pill-b", parsing: "pill-o", parsed: "pill-g", failed: "pill-r" }[r.status] || "pill-b"}`}>
                      {r.status}
                    </span>
                  </td>
                  <td>{new Date(r.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
