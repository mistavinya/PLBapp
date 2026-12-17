// Storage for uploaded billing files and generated reports.
//
// Uses Amazon S3 when S3_BUCKET is set (required for Textract — multi-page PDF analysis
// only accepts an S3 input, not inline bytes). Falls back to local disk when S3_BUCKET is
// not set, for offline dev with no AWS access — in that mode, Textract parsing is skipped
// (see billProcessingService.js).

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = process.env.UPLOAD_DIR
  ? path.resolve(process.cwd(), process.env.UPLOAD_DIR)
  : path.resolve(__dirname, "../../uploads");

fs.mkdirSync(uploadDir, { recursive: true });

const S3_BUCKET = process.env.S3_BUCKET;
export const storageMode = S3_BUCKET ? "s3" : "local";

let s3Client;
function getS3Client() {
  if (!s3Client) {
    s3Client = new S3Client({ region: process.env.AWS_REGION || "ap-south-1" });
  }
  return s3Client;
}

function safeName(originalName) {
  return `${Date.now()}-${originalName.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
}

/**
 * Persists an uploaded file and returns a reference to it.
 * @param {{ originalName: string, buffer: Buffer }} file
 * @returns {Promise<{ storageKey: string, url: string }>}
 *   storageKey: S3 object key (s3 mode) or filename (local mode) — this is what gets stored
 *   in the DB, and what Textract/parsing is pointed at. `url` here is only a same-request
 *   convenience value; for later reads, always regenerate via getFileUrl() — S3 presigned
 *   URLs expire, so one computed at upload time would go stale.
 */
export async function saveFile({ originalName, buffer }) {
  const name = safeName(originalName);

  if (storageMode === "s3") {
    const key = `bills/${name}`;
    await getS3Client().send(
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
        Body: buffer,
        ContentType: originalName.toLowerCase().endsWith(".pdf") ? "application/pdf" : "text/csv",
      })
    );
    return { storageKey: key, url: await getFileUrl(key) };
  }

  const fullPath = path.join(uploadDir, name);
  fs.writeFileSync(fullPath, buffer);
  return { storageKey: name, url: `/uploads/${name}` };
}

/** Regenerates a fresh, viewable URL for a stored file — call this on every read, not once at write time. */
export async function getFileUrl(storageKey) {
  if (storageMode === "s3") {
    return getSignedUrl(
      getS3Client(),
      new GetObjectCommand({ Bucket: S3_BUCKET, Key: storageKey }),
      { expiresIn: 3600 }
    );
  }
  return `/uploads/${storageKey}`;
}

export { uploadDir, S3_BUCKET };
