// Thin fetch wrapper, same spirit as Lens's "one shared helper" for API calls.

async function request(path, options = {}) {
  const res = await fetch(path, options);
  const isJson = res.headers.get("content-type")?.includes("application/json");
  const body = isJson ? await res.json() : null;

  if (!res.ok) {
    const message = body?.error || `Request failed (${res.status})`;
    throw new Error(message);
  }
  return body;
}

export function getCurrentUser() {
  return request("/api/me").then((body) => body.user);
}

export function listReports() {
  return request("/api/reports").then((body) => body.reports);
}

export function uploadReport({ file, clientName, billingMonth }) {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("clientName", clientName);
  formData.append("billingMonth", billingMonth);

  return request("/api/reports", { method: "POST", body: formData }).then((body) => body.report);
}

export function getReport(id) {
  return request(`/api/reports/${id}`).then((body) => body.report);
}

/** Re-runs Textract + pricing for a report from scratch (dev convenience; costs a Textract call). */
export function retryReport(id) {
  return request(`/api/reports/${id}/retry`, { method: "POST" }).then((body) => body.report);
}

export function getLineItems(id) {
  return request(`/api/reports/${id}/line-items`).then((body) => body.lineItems);
}

/** Returns null (not an error) while the report is still parsing — no recommendation exists yet. */
export function getRecommendation(id) {
  return request(`/api/reports/${id}/recommendation`)
    .then((body) => body.recommendation)
    .catch((err) => {
      if (err.message.includes("still be parsing") || err.message.includes("No recommendation")) return null;
      throw err;
    });
}

/** Recomputes the recommendation with a different 1yr/3yr customer discount pass-through %. */
export function recomputeRecommendation(id, { oneYrSplitPct, threeYrSplitPct }) {
  return request(`/api/reports/${id}/recommendation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ oneYrSplitPct, threeYrSplitPct }),
  }).then((body) => body.recommendation);
}

/** Workspace-wide defaults (currently: the RI/SP coverage threshold), set on the Settings page. */
export function getSettings() {
  return request("/api/settings").then((body) => body.settings);
}

export function updateSettings({ workloadCapPct }) {
  return request("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workloadCapPct }),
  }).then((body) => body.settings);
}
