import { useEffect, useState } from "react";
import { getSettings, updateSettings } from "../api/client.js";

export default function Settings() {
  const [settings, setSettings] = useState(null);
  const [capInput, setCapInput] = useState("");
  const [loadError, setLoadError] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getSettings()
      .then((s) => {
        setSettings(s);
        setCapInput(s.workloadCapPct);
      })
      .catch((err) => setLoadError(err.message));
  }, []);

  async function handleSave(e) {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const updated = await updateSettings({ workloadCapPct: Number(capInput) });
      setSettings(updated);
      setSaved(true);
    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page">
      <div className="content-header">
        <div>
          <h1>Settings</h1>
          <p className="muted">Workspace-wide defaults applied to every report.</p>
        </div>
      </div>

      {loadError && <div className="form-error">{loadError}</div>}

      {!settings ? (
        <div className="empty-state">Loading…</div>
      ) : (
        <div className="tw settings-card">
          <div className="tt">RI/SP Coverage Threshold</div>
          <form className="settings-form" onSubmit={handleSave}>
            <div className="field">
              <span>Workload % eligible for RI/SP</span>
              <input
                type="number"
                min="0"
                max="100"
                step="0.1"
                value={capInput}
                onChange={(e) => setCapInput(e.target.value)}
              />
            </div>

            <div className="actions">
              <button className="btn btn-p" type="submit" disabled={saving}>
                {saving ? "Saving…" : "Save"}
              </button>
              {saved && <span className="form-success">Saved — applies to new or recomputed reports.</span>}
              {saveError && <span className="form-error">{saveError}</span>}
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
