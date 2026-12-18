// Dev-only repository backed by a local JSON file. Used automatically when DATABASE_URL is
// not set, so the app runs with zero external dependencies while RDS access is pending.
// Same method signatures as pgReportsRepository.js — swapping is a one-line change in
// src/db/index.js, nothing else in the app needs to know which one is active.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { v4 as uuidv4 } from "uuid";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbFile = path.resolve(__dirname, "../../../data/db.json");

const DEFAULT_SETTINGS = { workloadCapPct: 80, amberBandPct: 10 };

function readDb() {
  if (!fs.existsSync(dbFile)) {
    return {
      billingReports: [],
      billLineItems: [],
      recommendations: [],
      recommendationItems: [],
      nonComputeRecommendations: [],
      settings: { ...DEFAULT_SETTINGS },
    };
  }
  const db = JSON.parse(fs.readFileSync(dbFile, "utf-8"));
  db.billLineItems ??= [];
  db.recommendations ??= [];
  db.recommendationItems ??= [];
  db.nonComputeRecommendations ??= [];
  db.settings ??= { ...DEFAULT_SETTINGS };
  return db;
}

function writeDb(data) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  fs.writeFileSync(dbFile, JSON.stringify(data, null, 2));
}

// --- Reports ---

export async function listReportsForUser(userId) {
  const db = readDb();
  return db.billingReports
    .filter((r) => r.uploadedBy === userId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export async function createReport({ uploadedBy, clientName, billingMonth, fileStorageKey, fileType }) {
  const db = readDb();
  const report = {
    id: uuidv4(),
    clientName,
    billingMonth, // "YYYY-MM"
    fileStorageKey,
    fileType,
    uploadedBy,
    status: "uploaded", // uploaded -> parsing -> parsed -> failed
    parseError: null,
    createdAt: new Date().toISOString(),
  };
  db.billingReports.push(report);
  writeDb(db);
  return report;
}

export async function getReportById(id) {
  const db = readDb();
  return db.billingReports.find((r) => r.id === id) || null;
}

export async function updateReportStatus(id, status, parseError = null) {
  const db = readDb();
  const report = db.billingReports.find((r) => r.id === id);
  if (!report) return null;
  report.status = status;
  report.parseError = parseError;
  writeDb(db);
  return report;
}

/** Pre-tax/post-tax totals, the compute MoM trend, and the invoicing entity's region — read off
 *  the bill's own summary page at parse time (see billParserService's extract* functions). */
export async function updateReportBillingMeta(id, { totalPretax, totalInclTax, computeGrowthTrendPct, billingEntityRegion, taxByService }) {
  const db = readDb();
  const report = db.billingReports.find((r) => r.id === id);
  if (!report) return null;
  report.totalPretax = totalPretax ?? null;
  report.totalInclTax = totalInclTax ?? null;
  report.computeGrowthTrendPct = computeGrowthTrendPct ?? null;
  report.billingEntityRegion = billingEntityRegion ?? null;
  report.taxByService = taxByService ?? null;
  writeDb(db);
  return report;
}

// --- Bill line items ---

export async function replaceLineItems(reportId, items) {
  const db = readDb();
  db.billLineItems = db.billLineItems.filter((li) => li.billingReportId !== reportId);
  const withIds = items.map((item) => ({ id: uuidv4(), billingReportId: reportId, ...item }));
  db.billLineItems.push(...withIds);
  writeDb(db);
  return withIds;
}

export async function getLineItemsForReport(reportId) {
  const db = readDb();
  return db.billLineItems.filter((li) => li.billingReportId === reportId);
}

// --- Recommendations ---

export async function saveRecommendation(reportId, { summary, items }) {
  const db = readDb();
  db.recommendations = db.recommendations.filter((r) => r.billingReportId !== reportId);
  db.recommendationItems = db.recommendationItems.filter((ri) => ri.billingReportId !== reportId);

  const recommendation = { id: uuidv4(), billingReportId: reportId, ...summary, createdAt: new Date().toISOString() };
  db.recommendations.push(recommendation);

  const itemsWithIds = items.map((item) => ({ id: uuidv4(), billingReportId: reportId, ...item }));
  db.recommendationItems.push(...itemsWithIds);

  writeDb(db);
  return { ...recommendation, items: itemsWithIds };
}

export async function getRecommendationForReport(reportId) {
  const db = readDb();
  const recommendation = db.recommendations.find((r) => r.billingReportId === reportId);
  if (!recommendation) return null;
  const items = db.recommendationItems.filter((ri) => ri.billingReportId === reportId);
  return { ...recommendation, items };
}

// --- Non-compute recommendations (Bedrock) ---

export async function saveNonComputeRecommendations(reportId, recommendations) {
  const db = readDb();
  db.nonComputeRecommendations = db.nonComputeRecommendations.filter((r) => r.billingReportId !== reportId);
  const withIds = recommendations.map((r) => ({ id: uuidv4(), billingReportId: reportId, ...r }));
  db.nonComputeRecommendations.push(...withIds);
  writeDb(db);
  return withIds;
}

export async function getNonComputeRecommendationsForReport(reportId) {
  const db = readDb();
  return db.nonComputeRecommendations.filter((r) => r.billingReportId === reportId);
}

// --- App settings (singleton — the RI/SP coverage threshold configured on the Settings page) ---

export async function getSettings() {
  const db = readDb();
  return { ...DEFAULT_SETTINGS, ...db.settings };
}

export async function updateSettings(partial, updatedBy) {
  const db = readDb();
  db.settings = { ...DEFAULT_SETTINGS, ...db.settings, ...partial, updatedBy, updatedAt: new Date().toISOString() };
  writeDb(db);
  return db.settings;
}
