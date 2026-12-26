import { z } from "zod";
import { dedupe, emptyBatch, parseFile, type Batch } from "@dfd/healthsync-parser";

const ts = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "expected 'YYYY-MM-DD HH:MM:SS' (WIB)");
const n = z.number().finite();

export const MAX_ROWS_PER_REQUEST = 5000;

export const BatchSchema = z.object({
  source: z.string().min(1).max(64).default("api"),
  file_name: z.string().max(256).nullish(),
  steps: z.array(z.object({ ts, steps: z.number().int().min(0) })).default([]),
  heart_rate: z.array(z.object({ ts, bpm: z.number().int().min(25).max(250) })).default([]),
  spo2: z.array(z.object({ ts, pct: n.min(50).max(100) })).default([]),
  sleep: z.array(z.object({ start_ts: ts, duration_s: z.number().int().positive(), stage: z.enum(["light", "deep", "rem", "awake"]) })).default([]),
  activities: z.array(z.object({
    type: z.string().min(1).max(64).transform((s) => s.toUpperCase()),
    name: z.string().max(128).nullish().transform((v) => v ?? null),
    start_ts: ts,
    elapsed_s: n.nullish().transform((v) => v ?? null),
    active_s: n.nullish().transform((v) => v ?? null),
    distance_km: n.nullish().transform((v) => v ?? null),
    kcal: n.nullish().transform((v) => v ?? null),
    steps: n.nullish().transform((v) => v ?? null),
    hr_avg: n.nullish().transform((v) => v ?? null),
    hr_max: n.nullish().transform((v) => v ?? null),
    source_app: z.string().max(128).nullish().transform((v) => v ?? null),
  })).default([]),
  body: z.array(z.object({
    ts,
    weight_kg: n.min(20).max(300).nullish().transform((v) => v ?? null),
    body_fat_pct: n.min(1).max(80).nullish().transform((v) => v ?? null),
    bmi: n.nullish().transform((v) => v ?? null),
    muscle_kg: n.nullish().transform((v) => v ?? null),
    bone_kg: n.nullish().transform((v) => v ?? null),
    water_pct: n.nullish().transform((v) => v ?? null),
  })).default([]),
});

export interface ParsedRequest {
  source: string;
  fileName: string | null;
  batch: Batch;
  warnings: string[];
}

export class BadRequest extends Error {}

/** Accepts either a JSON batch or a raw Health Sync CSV (Content-Type text/csv + X-File-Name). */
export async function readIngestRequest(req: Request): Promise<ParsedRequest> {
  const type = req.headers.get("content-type") ?? "";
  if (type.startsWith("text/csv") || type.startsWith("text/plain")) {
    const fileName = req.headers.get("x-file-name");
    if (!fileName) throw new BadRequest("X-File-Name header is required for CSV uploads");
    const r = parseFile(decodeURIComponent(fileName), await req.text());
    return { source: req.headers.get("x-source") ?? "healthsync_drive", fileName: decodeURIComponent(fileName), batch: r.batch, warnings: r.warnings };
  }

  let json: unknown;
  try { json = await req.json(); } catch { throw new BadRequest("body is not valid JSON"); }
  const parsed = BatchSchema.safeParse(json);
  if (!parsed.success) throw new BadRequest(parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const { source, file_name, ...rows } = parsed.data;
  const batch: Batch = { ...emptyBatch(), ...rows };
  const total = Object.values(rows).reduce((a, r) => a + r.length, 0);
  if (total > MAX_ROWS_PER_REQUEST) throw new BadRequest(`too many rows (${total}); send at most ${MAX_ROWS_PER_REQUEST} per request`);
  dedupe(batch);
  return { source, fileName: file_name ?? null, batch, warnings: [] };
}
