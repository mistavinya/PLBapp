import { useState } from "react";
import { X, UploadCloud } from "lucide-react";
import { uploadReport } from "../api/client.js";

export default function UploadModal({ onClose, onUploaded }) {
  const [clientName, setClientName] = useState("");
  const [billingMonth, setBillingMonth] = useState("");
  const [file, setFile] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);

    if (!file) {
      setError("Choose a billing file (PDF or CSV) to upload.");
      return;
    }

    setSubmitting(true);
    try {
      const report = await uploadReport({ file, clientName, billingMonth });
      onUploaded(report);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Upload Billing Report</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-body">
          <label className="field">
            <span>Client name</span>
            <input
              type="text"
              value={clientName}
              onChange={(e) => setClientName(e.target.value)}
              placeholder="e.g. Stemz Global FZCO"
              required
            />
          </label>

          <label className="field">
            <span>Billing month</span>
            <input
              type="month"
              value={billingMonth}
              onChange={(e) => setBillingMonth(e.target.value)}
              required
            />
          </label>

          <label className="field dropzone">
            <UploadCloud size={28} />
            <span>{file ? file.name : "Click to choose a PDF or CSV billing file"}</span>
            <input
              type="file"
              accept=".pdf,.csv,application/pdf,text/csv"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              hidden
            />
          </label>

          {error && <div className="form-error">{error}</div>}

          <div className="modal-actions">
            <button type="button" className="btn btn-o" onClick={onClose} disabled={submitting}>
              Cancel
            </button>
            <button type="submit" className="btn btn-p" disabled={submitting}>
              {submitting ? "Uploading…" : "Upload"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
