import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import path from "path";
import { fileURLToPath } from "url";

import { mockAuth } from "./middleware/mockAuth.js";
import { uploadDir } from "./services/storageService.js";
import { activeBackend } from "./db/index.js";
import meRouter from "./routes/me.js";
import reportsRouter from "./routes/reports.js";
import settingsRouter from "./routes/settings.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 4000;

app.use(helmet({ crossOriginResourcePolicy: false })); // allow serving /uploads to the Vite dev origin
app.use(cors({ origin: process.env.WEB_ORIGIN || "http://localhost:5173" }));
app.use(morgan("dev"));
app.use(express.json());
app.use(rateLimit({ windowMs: 60_000, max: 120 }));

// Local-disk file storage stand-in for S3 (dev only — see services/storageService.js).
app.use("/uploads", express.static(uploadDir));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", service: "plb-savings-engine-api", dbBackend: activeBackend });
});

app.use(mockAuth); // TEMPORARY — see middleware/mockAuth.js
app.use("/api/me", meRouter);
app.use("/api/reports", reportsRouter);
app.use("/api/settings", settingsRouter);

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(PORT, () => {
  console.log(`PLB Savings Engine API listening on http://localhost:${PORT}`);
  console.log(`DB backend: ${activeBackend}${activeBackend === "file" ? " (dev fallback — set DATABASE_URL to use Postgres)" : ""}`);
});
