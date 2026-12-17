import { Router } from "express";
import { z } from "zod";
import { reportsRepository } from "../db/index.js";

const router = Router();

// GET /api/settings — workspace-wide defaults (currently: the RI/SP coverage threshold used
// to flag reports for admin approval). Configured on the Settings page, applied to every
// report's recommendation at generation time unless explicitly overridden per-request.
router.get("/", async (req, res, next) => {
  try {
    const settings = await reportsRepository.getSettings();
    res.json({ settings });
  } catch (err) {
    next(err);
  }
});

// Only the target % itself is user-editable — the ±2 (green) / ±10 (amber) band widths around
// it are fixed in recommendationEngine.js, not configurable here.
const updateSettingsSchema = z.object({
  workloadCapPct: z.number().min(0).max(100),
});

// PUT /api/settings — update the coverage target. Does not retroactively recompute any
// already-generated recommendation; it applies the next time one is generated or recomputed.
router.put("/", async (req, res, next) => {
  try {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0].message });
    }
    const settings = await reportsRepository.updateSettings(parsed.data, req.user.id);
    res.json({ settings });
  } catch (err) {
    next(err);
  }
});

export default router;
