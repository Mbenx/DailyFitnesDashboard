import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

const TABLES = ["steps", "heart_rate", "spo2", "sleep_segments", "sleep_sessions", "activities", "body_composition", "ingest_log", "drive_files", "kv"];

beforeEach(async () => {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});
