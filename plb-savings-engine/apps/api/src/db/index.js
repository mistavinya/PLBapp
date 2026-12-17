// Picks the repository implementation based on whether DATABASE_URL is configured.
// See GETTING_STARTED.md / REQUIREMENTS.md for when to switch this over for real.

import * as fileRepo from "./file/fileReportsRepository.js";
import * as pgRepo from "./pg/pgReportsRepository.js";

const usingPg = Boolean(process.env.DATABASE_URL);

export const reportsRepository = usingPg ? pgRepo : fileRepo;
export const activeBackend = usingPg ? "postgres" : "file";
