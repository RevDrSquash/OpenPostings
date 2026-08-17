#!/usr/bin/env node
/**
 * Bulk-import companies into the seeded `companies` table in jobs.db.
 *
 * Usage:
 *   node scripts/add-companies.js <candidates.json> [--dry-run] [--no-verify]
 *
 * The input file is a JSON array of candidates:
 *   [{ "company_name": "Shopify", "url_string": "https://job-boards.greenhouse.io/shopify" }, ...]
 *
 * For each candidate the script:
 *   1. Classifies the URL with the same parser the Chrome extension uses
 *      (classifySeededCompanySourceUrl from server/index.js), which detects the
 *      ATS and canonicalizes the URL.
 *   2. Unless --no-verify is passed, checks the board actually exists by hitting
 *      the ATS's public API (Greenhouse/Lever/Ashby/Workday) or fetching the
 *      board page for other ATS.
 *   3. Upserts {company_name, url_string, ATS_name} via the same service the
 *      extension endpoint uses (ON CONFLICT(url_string) DO UPDATE).
 *
 * --dry-run classifies and verifies but writes nothing.
 */

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const DB_PATH = process.env.DB_PATH || path.join(REPO_ROOT, "jobs.db");
const FETCH_TIMEOUT_MS = 15000;

const { classifySeededCompanySourceUrl } = require(path.join(REPO_ROOT, "server", "index.js"));
const { upsertSeededCompanySource } = require(path.join(REPO_ROOT, "server", "services", "seeded-source.js"));
const { openDatabase } = require(path.join(REPO_ROOT, "server", "db", "open-database.js"));

function parseArgs(argv) {
  const args = { file: "", dryRun: false, verify: true };
  for (const arg of argv.slice(2)) {
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--no-verify") args.verify = false;
    else if (!arg.startsWith("--")) args.file = arg;
  }
  return args;
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, {
      redirect: "follow",
      ...options,
      signal: controller.signal,
      headers: {
        "user-agent": "OpenPostings seeded-company importer",
        ...(options.headers || {})
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function verifyGreenhouse(boardToken) {
  const response = await fetchWithTimeout(
    `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs`
  );
  if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
  const body = await response.json();
  const count = Array.isArray(body?.jobs) ? body.jobs.length : 0;
  return { ok: true, detail: `${count} live jobs` };
}

async function verifyLever(organization) {
  const response = await fetchWithTimeout(
    `https://api.lever.co/v0/postings/${encodeURIComponent(organization)}?mode=json&limit=1`
  );
  if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
  const body = await response.json();
  if (!Array.isArray(body)) return { ok: false, detail: "unexpected response shape" };
  return { ok: true, detail: body.length > 0 ? "board live with postings" : "board live (0 postings)" };
}

async function verifyAshby(organizationSlug) {
  const response = await fetchWithTimeout(
    `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(organizationSlug)}`
  );
  if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
  const body = await response.json();
  const count = Array.isArray(body?.jobs) ? body.jobs.length : 0;
  return { ok: true, detail: `${count} live jobs` };
}

async function verifyWorkday(canonicalUrl) {
  let parsed;
  try {
    parsed = new URL(canonicalUrl);
  } catch {
    return { ok: false, detail: "unparseable Workday URL" };
  }
  const tenant = parsed.hostname.split(".")[0];
  const pathSegments = parsed.pathname.split("/").filter(Boolean);
  // Career-site path may be prefixed with a locale segment such as en-US.
  const site = pathSegments.find((segment) => !/^[a-z]{2}-[A-Z]{2}$/.test(segment));
  if (!tenant || !site) return { ok: false, detail: "could not derive tenant/site" };

  const endpoint = `https://${parsed.hostname}/wday/cxs/${tenant}/${site}/jobs`;
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ appliedFacets: {}, limit: 1, offset: 0, searchText: "" })
  });
  if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
  const body = await response.json();
  const total = Number(body?.total || 0);
  return { ok: true, detail: `${total} live jobs` };
}

async function verifyGenericPage(url) {
  let response = null;
  try {
    response = await fetchWithTimeout(url, { method: "HEAD" });
    if (response.status === 405 || response.status === 403) {
      response = await fetchWithTimeout(url, { method: "GET" });
    }
  } catch {
    response = await fetchWithTimeout(url, { method: "GET" });
  }
  if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
  return { ok: true, detail: `page reachable (HTTP ${response.status})` };
}

async function verifyBoard(classification) {
  const identifier = String(classification.company_identifier || "").trim();
  const url = classification.canonical_url || classification.normalized_url;
  switch (classification.ats) {
    case "greenhouse":
      return verifyGreenhouse(identifier);
    case "lever":
      return verifyLever(identifier);
    case "ashby":
      return verifyAshby(identifier);
    case "workday":
      return verifyWorkday(url);
    default:
      return verifyGenericPage(url);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.file) {
    console.error("Usage: node scripts/add-companies.js <candidates.json> [--dry-run] [--no-verify]");
    process.exit(1);
  }

  const filePath = path.resolve(args.file);
  const candidates = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(candidates)) {
    console.error("Input file must contain a JSON array of {company_name, url_string} objects.");
    process.exit(1);
  }

  const db = args.dryRun ? null : await openDatabase({ filename: DB_PATH });
  const summary = { inserted: 0, updated: 0, skipped: 0, failed: 0 };

  for (const candidate of candidates) {
    const companyNameInput = String(candidate?.company_name || "").trim();
    const urlInput = String(candidate?.url_string || candidate?.url || "").trim();
    const label = companyNameInput || urlInput || "(empty entry)";

    if (!urlInput) {
      summary.skipped += 1;
      console.log(`SKIP   ${label}: missing url_string`);
      continue;
    }

    const classification = classifySeededCompanySourceUrl(urlInput);
    if (!classification.supported) {
      summary.skipped += 1;
      console.log(`SKIP   ${label}: ${classification.reason} (${classification.message || urlInput})`);
      continue;
    }

    if (args.verify) {
      let verification;
      try {
        verification = await verifyBoard(classification);
      } catch (error) {
        verification = { ok: false, detail: String(error?.message || error) };
      }
      if (!verification.ok) {
        summary.failed += 1;
        console.log(`FAIL   ${label} [${classification.ats}]: ${verification.detail}`);
        continue;
      }
      var verifyDetail = verification.detail;
    }

    const companyName =
      companyNameInput ||
      String(classification.suggested_company_name || classification.company_identifier || "").trim();
    const urlString = classification.canonical_url || classification.normalized_url;

    if (args.dryRun) {
      summary.inserted += 1;
      console.log(`OK     ${label} [${classification.ats}] ${urlString}${verifyDetail ? ` — ${verifyDetail}` : ""} (dry run)`);
      continue;
    }

    const result = await upsertSeededCompanySource(db, {
      company_name: companyName,
      url_string: urlString,
      ATS_name: classification.ats
    });
    summary[result.action] += 1;
    console.log(
      `${result.action.toUpperCase().padEnd(6)} ${companyName} [${classification.ats}] ${urlString}${verifyDetail ? ` — ${verifyDetail}` : ""}`
    );
  }

  if (db) await db.close();
  console.log(
    `\nDone. inserted=${summary.inserted} updated=${summary.updated} skipped=${summary.skipped} failed=${summary.failed}` +
      (args.dryRun ? " (dry run — nothing written)" : "")
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
