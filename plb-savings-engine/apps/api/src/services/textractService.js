// Amazon Textract integration — extracts tables from the uploaded AWS billing PDF.
//
// Multi-page PDF analysis only works via the asynchronous Start/Get APIs with an S3 input
// (the synchronous AnalyzeDocument API is limited to single-page PDFs), which is why
// storageService uploads to S3 rather than keeping files local-only once S3_BUCKET is set.
//
// Validated against a real 14-page AWS bill in this account (ap-south-1, ADMIN SSO profile
// plb-web) on 16 Dec: job completed in ~35s, returned 23 tables across pages, and the
// reconstructed EC2 Linux/Windows/SQL totals matched the previously-verified figures exactly.

import { TextractClient, StartDocumentAnalysisCommand, GetDocumentAnalysisCommand } from "@aws-sdk/client-textract";

const client = new TextractClient({ region: process.env.AWS_REGION || "ap-south-1" });

const POLL_INTERVAL_MS = 4000;
const MAX_POLL_ATTEMPTS = 45; // ~3 minutes — a 14-page bill took ~35s in testing, leaves headroom

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs Textract table analysis on an S3 object and returns the full, paginated set of Blocks.
 * @param {{ bucket: string, key: string }} params
 * @returns {Promise<object[]>} Textract Block objects (LINE, TABLE, CELL, WORD, ...)
 */
export async function analyzeDocument({ bucket, key }) {
  const log = (msg) => console.log(`[textract ${key}] ${msg}`);

  log("starting StartDocumentAnalysisCommand...");
  const start = await client.send(
    new StartDocumentAnalysisCommand({
      DocumentLocation: { S3Object: { Bucket: bucket, Name: key } },
      FeatureTypes: ["TABLES"],
    })
  );
  const jobId = start.JobId;
  log(`job started: ${jobId}`);

  let status = "IN_PROGRESS";
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS && status === "IN_PROGRESS"; attempt++) {
    await sleep(POLL_INTERVAL_MS);
    const check = await client.send(new GetDocumentAnalysisCommand({ JobId: jobId }));
    status = check.JobStatus;
    log(`poll attempt ${attempt + 1}/${MAX_POLL_ATTEMPTS}: ${status}`);
  }

  if (status !== "SUCCEEDED") {
    throw new Error(`Textract job ${jobId} ended with status ${status || "TIMEOUT"}`);
  }

  // Aggregate all pages of results — a single GetDocumentAnalysis call caps out well before
  // a multi-page bill's full block count, so NextToken must be followed until exhausted.
  const allBlocks = [];
  let nextToken;
  let page = 0;
  do {
    const resp = await client.send(
      new GetDocumentAnalysisCommand({ JobId: jobId, NextToken: nextToken, MaxResults: 1000 })
    );
    allBlocks.push(...(resp.Blocks || []));
    nextToken = resp.NextToken;
    page += 1;
    log(`fetched result batch ${page}, total blocks so far: ${allBlocks.length}, more: ${Boolean(nextToken)}`);
  } while (nextToken);

  log(`done, ${allBlocks.length} total blocks`);
  return allBlocks;
}
