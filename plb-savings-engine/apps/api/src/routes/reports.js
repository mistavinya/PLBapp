import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { reportsRepository } from "../db/index.js";
import { saveFile, getFileUrl } from "../services/storageService.js";
import { processReportAsync } from "../services/billProcessingService.js";
import { generateRecommendation } from "../services/recommendationEngine.js";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB, generous for a billing PDF/CSV
});

const uploadBodySchema = z.object({
  clientName: z.string().trim().min(1, "Client name is required"),
  billingMonth: z
    .string()
    .regex(/^\d{4}-\d{2}$/, "Billing month must be in YYYY-MM format"),
});

const ALLOWED_TYPES = {
  "application/pdf": "pdf",
  "text/csv": "csv",
  "application/vnd.ms-excel": "csv",
};

async function withFileUrl(report) {
  return { ...report, fileUrl: await getFileUrl(report.fileStorageKey) };
}

// GET /api/reports — previous reports for the signed-in user, newest first.
router.get("/", async (req, res, next) => {
  try {
    const reports = await reportsRepository.listReportsForUser(req.user.id);
    res.json({ reports: await Promise.all(reports.map(withFileUrl)) });
  } catch (err) {
    next(err);
  }
});

// GET /api/reports/:id — single report, with its status (uploaded/parsing/parsed/failed).
router.get("/:id", async (req, res, next) => {
  try {
    const report = await reportsRepository.getReportById(req.params.id);
    if (!report) return res.status(404).json({ error: "Report not found" });
    res.json({ report: await withFileUrl(report) });
  } catch (err) {
    next(err);
  }
});

// GET /api/reports/:id/line-items — the parsed bill_line_items for this report.
router.get("/:id/line-items", async (req, res, next) => {
  try {
    const lineItems = await reportsRepository.getLineItemsForReport(req.params.id);
    res.json({ lineItems });
  } catch (err) {
    next(err);
  }
});

// GET /api/reports/:id/recommendation — the computed RI/SP recommendation table.
router.get("/:id/recommendation", async (req, res, next) => {
  try {
    const recommendation = await reportsRepository.getRecommendationForReport(req.params.id);
    if (!recommendation) return res.status(404).json({ error: "No recommendation yet — report may still be parsing." });
    res.json({ recommendation });
  } catch (err) {
    next(err);
  }
});

// POST /api/reports/:id/recommendation — recompute with salesperson-edited allocation values
// (FR-5), per "PLB Algorithm Spec.md" §2. split1yrPct implies split3yrPct = 100 - split1yrPct,
// so only one needs sending.
const recomputeBodySchema = z.object({
  workloadPct: z.number().min(0).max(100).optional(),
  passThroughPct: z.number().min(0).max(100).optional(),
  split1yrPct: z.number().min(0).max(100).optional(),
  leftoverMinHours: z.number().min(0).optional(),
  hoursBasis: z.enum(["actual", "standard"]).optional(),
});

router.post("/:id/recommendation", async (req, res, next) => {
  try {
    const parsed = recomputeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0].message });
    }
    const recommendation = await generateRecommendation(req.params.id, parsed.data);
    res.json({ recommendation });
  } catch (err) {
    next(err);
  }
});

// POST /api/reports/:id/retry — re-run parsing for a report that's stuck.
//
// Needed because background parsing has no durability: if the server restarts mid-job
// (nodemon auto-restarting on a file save during dev is the common case), the in-flight
// Textract/Pricing work is killed outright, but the report's status was already written as
// "parsing" and nothing ever updates it afterward. There's no job queue (SQS, etc.) behind
// this for v1, so "retry" just means "run the same pipeline again from scratch" — safe to
// call repeatedly, since it fully replaces the report's line items and recommendation.
router.post("/:id/retry", async (req, res, next) => {
  try {
    const report = await reportsRepository.getReportById(req.params.id);
    if (!report) return res.status(404).json({ error: "Report not found" });

    await reportsRepository.updateReportStatus(report.id, "uploaded");
    res.json({ report: await withFileUrl({ ...report, status: "uploaded" }) });

    processReportAsync(report.id, report.fileStorageKey, report.fileType).catch((err) => {
      console.error(`Retry failed for report ${report.id}:`, err);
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/reports — upload a new billing file (PDF or CSV) and record it.
router.post("/", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "A file is required (field name: file)." });
    }

    const fileType = ALLOWED_TYPES[req.file.mimetype];
    if (!fileType) {
      return res.status(400).json({
        error: `Unsupported file type "${req.file.mimetype}". Upload a PDF or CSV billing report.`,
      });
    }

    const parsed = uploadBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0].message });
    }
    const { clientName, billingMonth } = parsed.data;

    const { storageKey } = await saveFile({
      originalName: req.file.originalname,
      buffer: req.file.buffer,
    });

    const report = await reportsRepository.createReport({
      uploadedBy: req.user.id,
      clientName,
      billingMonth,
      fileStorageKey: storageKey,
      fileType,
    });

    res.status(201).json({ report: await withFileUrl(report) });

    // Parsing runs after the response is sent — the upload itself should feel instant.
    // Status transitions uploaded -> parsing -> parsed/failed; poll GET /api/reports to see it update.
    processReportAsync(report.id, storageKey, fileType).catch((err) => {
      console.error(`Background parsing failed for report ${report.id}:`, err);
    });
  } catch (err) {
    next(err);
  }
});

export default router;
