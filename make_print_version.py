import re

SRC = "PLB Savings Engine – Enhanced Full Report.html"
OUT = "PLB Savings Engine – Print Version.html"

with open(SRC, "r", encoding="utf-8") as f:
    html = f.read()

override_css = """
<style>
/* ---- PRINT-ALL OVERRIDE (generated for PDF export) ---- */
@media print, screen {
  .mp1,.mp2,.mp3,.mp4,.mp5,.mp6 { display:block !important; }
  .rp, .vp, .np { display:block !important; }
  .mp1,.mp2,.mp3,.mp4,.mp5,.mp6 { page-break-before: always; break-before: page; padding-top:10px; }
  .mp1 { page-break-before: avoid; break-before: avoid; }
  .tc, .tabs, .stabs, .cfg, .ch .acts, .bc { display:none !important; }
  .section-h { font-size:19px; font-weight:800; color:#0f1b2d; margin:4px 0 14px; padding-bottom:8px; border-bottom:3px solid #0073bb; }
  .subsection-h { font-size:13px; font-weight:700; color:#0073bb; margin:22px 0 8px; text-transform:uppercase; letter-spacing:.04em; }
  body { background:#fff; }
  .ct { padding:14px 24px 40px; }
}
</style>
</head>
"""
html = html.replace("</head>", override_css, 1)

headers = {
    'class="mp1"': ('class="mp1"', "1 &middot; Consolidated Summary"),
    'class="mp2"': ('class="mp2"', "2 &middot; Pricing Table (Resource-Level RI/SP Breakdown)"),
    'class="mp3"': ('class="mp3"', "3 &middot; Cost &amp; Savings Summary"),
    'class="mp4"': ('class="mp4"', "4 &middot; Region-Wise Breakdown"),
    'class="mp5"': ('class="mp5"', "5 &middot; Non-Compute Recommendations"),
    'class="mp6"': ('class="mp6"', "6 &middot; Anomalies &amp; Alerts"),
}

for key, (cls, title) in headers.items():
    pattern = f'<div {cls}>'
    replacement = f'<div {cls}><div class="section-h">{title}</div>'
    html = html.replace(pattern, replacement, 1)

# Add sub-headers for the pricing sub-tabs (rp1-4) and others for clarity
sub_headers = {
    'class="rp rp1"': "EC2 &ndash; Linux/UNIX",
    'class="rp rp2"': "EC2 &ndash; Windows",
    'class="rp rp3"': "RDS &ndash; SQL Server",
    'class="rp rp4"': "Consolidated &ndash; All Compute",
    'class="vp vp1"': "Region View",
    'class="vp vp2"': "Cross-Region Consolidated",
}
for cls, title in sub_headers.items():
    pattern = f'<div {cls}>'
    replacement = f'<div {cls}><div class="subsection-h">{title}</div>'
    html = html.replace(pattern, replacement, 1)

# The source mockup file is truncated mid-row inside Tab 4 (Region-Wise) and
# never contains Tab 5 (Non-Compute Recommendations) / Tab 6 (Anomalies & Alerts)
# content, and is missing all closing tags. Close it off cleanly so it renders
# without a broken/dangling row.
if not html.rstrip().endswith("</html>"):
    html = html.rstrip()
    if html.endswith("</tr"):
        html += ">"
    html += """
        </tbody>
      </table>
    </div>
  </div>
  <div class="mp5"><div class="section-h">5 &middot; Non-Compute Recommendations</div>
    <div class="alert">
      <div class="alert-icon">&#9432;</div>
      <div class="alert-text"><strong>Note:</strong> Detailed per-recommendation cards for this tab were not present in
      the source draft. All 15 non-compute line items, their current cost, savings range, discount %, priority and
      effort are already itemised in the <strong>Consolidated Savings Summary</strong> table on Tab 1 (Storage,
      Network &amp; Transfer, Management &amp; Security Services, Compute Right-Sizing groups) and are reflected in
      the Non-Compute Savings total of <strong>$1,471 &ndash; $2,658/mo</strong> used throughout this report.</div>
    </div>
  </div>
  <div class="mp6"><div class="section-h">6 &middot; Anomalies &amp; Alerts</div>
    <div class="alert alert-r">
      <div class="alert-icon">&#9888;</div>
      <div class="alert-text"><strong>Note:</strong> A dedicated anomalies tab was not present in the source draft.
      Anomaly indicators already captured elsewhere in this report include: EC2 compute +32% MoM, Singapore region
      +5.9% MoM, 9 idle/unattached Elastic IPs ($33.23/mo waste), 2.76M S3 Glacier Deep Archive PUT requests
      (batching candidate), and a full-month-active DMS instance pending a completion check ($83.33/mo).</div>
    </div>
  </div>
</div>
</body>
</html>"""

with open(OUT, "w", encoding="utf-8") as f:
    f.write(html)

print(f"Wrote {OUT} ({len(html)} chars)")
