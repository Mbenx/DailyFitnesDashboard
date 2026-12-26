/**
 * One-off backfill: reads Health Sync CSVs from a local folder (e.g. the
 * "Health Sync …" folders downloaded from Google Drive as ZIP and extracted)
 * and sends them to the Worker's /ingest endpoint.
 *
 *   pnpm backfill --dir ./data/healthsync --url https://health-pipeline.<sub>.workers.dev --token $INGEST_TOKEN
 *   pnpm backfill --dir ./data/healthsync --dry-run
 *
 * Re-running is safe: the Worker upserts on primary keys.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { batchSize, chunkBatch, granularity, isIgnoredFile, parseFile, type Batch } from "@dfd/healthsync-parser";

const { values: args } = parseArgs({
  options: {
    dir: { type: "string" },
    url: { type: "string", default: process.env.HEALTH_API_URL },
    token: { type: "string", default: process.env.INGEST_TOKEN },
    "chunk-size": { type: "string", default: "1500" },
    "dry-run": { type: "boolean", default: false },
  },
});

if (!args.dir) {
  console.error("Usage: pnpm backfill --dir <folder> [--url <worker url>] [--token <INGEST_TOKEN>] [--chunk-size 1500] [--dry-run]");
  process.exit(1);
}
if (!args["dry-run"] && (!args.url || !args.token)) {
  console.error("--url and --token (or HEALTH_API_URL / INGEST_TOKEN env) are required unless --dry-run");
  process.exit(1);
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// Monthly → weekly → daily → activities: order does not matter for correctness
// (upsert), but makes the log easier to follow.
const ORDER = { monthly: 0, weekly: 1, daily: 2, activity: 3, unknown: 4 } as const;
const files = walk(args.dir)
  .filter((p) => !isIgnoredFile(p))
  .sort((a, b) => ORDER[granularity(a.split("/").pop()!)] - ORDER[granularity(b.split("/").pop()!)] || a.localeCompare(b));

const chunkSize = Number(args["chunk-size"]);
const totals: Record<string, number> = {};
let failed = 0;

async function send(fileName: string, chunk: Batch, attempt = 1): Promise<void> {
  const res = await fetch(new URL("/ingest", args.url), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${args.token}` },
    body: JSON.stringify({ source: "healthsync_drive_backfill", file_name: fileName, ...chunk }),
  });
  if (res.ok) return;
  const text = await res.text();
  if (attempt < 3 && res.status >= 500) {
    await new Promise((r) => setTimeout(r, 1000 * attempt));
    return send(fileName, chunk, attempt + 1);
  }
  throw new Error(`${res.status} ${text.slice(0, 300)}`);
}

for (const path of files) {
  const name = path.split("/").pop()!;
  const { kind, batch, warnings } = parseFile(name, readFileSync(path, "utf8"));
  const n = batchSize(batch);
  totals[kind ?? "unknown"] = (totals[kind ?? "unknown"] ?? 0) + n;
  const warn = warnings.length ? ` (${warnings.length} warning(s))` : "";
  if (args["dry-run"] || n === 0) {
    console.log(`${args["dry-run"] ? "[dry-run] " : ""}${relative(args.dir, path)}: ${kind ?? "?"} ${n} rows${warn}`);
    continue;
  }
  try {
    for (const chunk of chunkBatch(batch, chunkSize)) await send(name, chunk);
    console.log(`✓ ${relative(args.dir, path)}: ${kind} ${n} rows${warn}`);
  } catch (e) {
    failed++;
    console.error(`✗ ${relative(args.dir, path)}: ${(e as Error).message}`);
  }
}

console.log("\nRows per kind (before de-duplication across files):", totals);
if (failed) {
  console.error(`${failed} file(s) failed; re-run to retry (safe, idempotent).`);
  process.exit(1);
}
