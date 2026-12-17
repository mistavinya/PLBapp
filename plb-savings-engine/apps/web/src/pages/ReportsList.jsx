import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { FileText, Plus, RefreshCw, ChevronRight } from "lucide-react";
import { listReports } from "../api/client.js";
import UploadModal from "../components/UploadModal.jsx";

function formatDate(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function formatMonth(ym) {
  if (!ym) return "—";
  const [year, month] = ym.split("-");
  return new Date(Number(year), Number(month) - 1, 1).toLocaleDateString(undefined, { year: "numeric", month: "long" });
}

function StatusPill({ status }) {
  const label = { uploaded: "Uploaded", parsing: "Parsing…", parsed: "Parsed", failed: "Failed" }[status] || status;
  const cls = { uploaded: "pill-b", parsing: "pill-o", parsed: "pill-g", failed: "pill-r" }[status] || "pill-b";
  return <span className={`pill ${cls}`}>{label}</span>;
}

const ACTIVE_STATUSES = new Set(["uploaded", "parsing"]);

export default function ReportsList() {
  const navigate = useNavigate();
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showUpload, setShowUpload] = useState(false);

  async function loadAll() {
    setLoading(true);
    setError(null);
    try {
      setReports(await listReports());
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadAll();
  }, []);

  // Auto-refresh while anything is still uploading/parsing in the background, so the status
  // pill updates (and the row becomes clickable) without a manual refresh click.
  useEffect(() => {
    if (!reports.some((r) => ACTIVE_STATUSES.has(r.status))) return;
    const timer = setInterval(() => {
      listReports().then(setReports).catch(() => {});
    }, 4000);
    return () => clearInterval(timer);
  }, [reports]);

  function handleUploaded(report) {
    setReports((prev) => [report, ...prev]);
    setShowUpload(false);
  }

  return (
    <div className="page">
      <div className="content-header">
        <div>
          <h1>Your Reports</h1>
          <p className="muted">Billing reports you've uploaded, and their processing status.</p>
        </div>
        <div className="actions">
          <button className="btn btn-o" onClick={loadAll} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
          <button className="btn btn-p" onClick={() => setShowUpload(true)}>
            <Plus size={14} /> Upload New Bill
          </button>
        </div>
      </div>

      {error && <div className="form-error" style={{ marginBottom: 14 }}>{error}</div>}

      {loading ? (
        <div className="empty-state">Loading…</div>
      ) : reports.length === 0 ? (
        <div className="empty-state">
          <FileText size={32} />
          <p>No reports yet. Upload your first AWS billing report to get started.</p>
          <button className="btn btn-p" onClick={() => setShowUpload(true)}>
            <Plus size={14} /> Upload New Bill
          </button>
        </div>
      ) : (
        <div className="tw">
          <table>
            <thead>
              <tr>
                <th>Client</th>
                <th>Billing Month</th>
                <th>File</th>
                <th>Status</th>
                <th>Uploaded</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {reports.map((r) => (
                <tr key={r.id} className="clickable-row" onClick={() => navigate(`/reports/${r.id}`)}>
                  <td className="i">{r.clientName}</td>
                  <td>{formatMonth(r.billingMonth)}</td>
                  <td>
                    <a href={r.fileUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                      {r.fileType.toUpperCase()} file
                    </a>
                  </td>
                  <td>
                    <StatusPill status={r.status} />
                  </td>
                  <td>{formatDate(r.createdAt)}</td>
                  <td className="row-arrow"><ChevronRight size={16} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showUpload && <UploadModal onClose={() => setShowUpload(false)} onUploaded={handleUploaded} />}
    </div>
  );
}
