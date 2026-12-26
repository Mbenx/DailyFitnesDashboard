/**
 * Parser for the CSV files that the Health Sync app (appyhapps.nl) writes to
 * Google Drive when Huawei Health is the source. Column headers are in
 * Indonesian because the app follows the phone's language.
 *
 * All timestamps are local time (Asia/Jakarta) without an offset, written as
 * `YYYY.MM.DD HH:MM:SS`. We normalise them to `YYYY-MM-DD HH:MM:SS`.
 */

export type Kind = "steps" | "heart_rate" | "sleep" | "spo2" | "activity" | "body";

export interface StepRow { ts: string; steps: number }
export interface HeartRateRow { ts: string; bpm: number }
export interface Spo2Row { ts: string; pct: number }
export type SleepStage = "light" | "deep" | "rem" | "awake";
export interface SleepRow { start_ts: string; duration_s: number; stage: SleepStage }
export interface ActivityRow {
  type: string;
  name: string | null;
  start_ts: string;
  elapsed_s: number | null;
  active_s: number | null;
  distance_km: number | null;
  kcal: number | null;
  steps: number | null;
  hr_avg: number | null;
  hr_max: number | null;
  source_app: string | null;
}
export interface BodyRow {
  ts: string;
  weight_kg: number | null;
  body_fat_pct: number | null;
  bmi: number | null;
  muscle_kg: number | null;
  bone_kg: number | null;
  water_pct: number | null;
}

export interface Batch {
  steps: StepRow[];
  heart_rate: HeartRateRow[];
  spo2: Spo2Row[];
  sleep: SleepRow[];
  activities: ActivityRow[];
  body: BodyRow[];
}

export interface ParseResult {
  kind: Kind | null;
  batch: Batch;
  warnings: string[];
}

export function emptyBatch(): Batch {
  return { steps: [], heart_rate: [], spo2: [], sleep: [], activities: [], body: [] };
}

export function batchSize(b: Batch): number {
  return b.steps.length + b.heart_rate.length + b.spo2.length + b.sleep.length + b.activities.length + b.body.length;
}

// ---------------------------------------------------------------- helpers

/** `2026.01.15 08:00:00` (or `2026-01-15 08:00`) → `2026-01-15 08:00:00`. */
export function normalizeTs(raw: string): string | null {
  const m = /^(\d{4})[.\-/](\d{2})[.\-/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return `${y}-${mo}-${d} ${h}:${mi}:${s ?? "00"}`;
}

/** Adds seconds to a local `YYYY-MM-DD HH:MM:SS` timestamp (no DST in WIB). */
export function addSeconds(ts: string, seconds: number): string {
  const d = new Date(ts.replace(" ", "T") + "Z");
  d.setUTCSeconds(d.getUTCSeconds() + seconds);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

export function num(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const t = raw.trim();
  if (t === "" || t.toLowerCase() === "null" || t.toLowerCase() === "nan") return null;
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function str(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const t = raw.trim();
  return t === "" || t.toLowerCase() === "null" ? null : t;
}

/** Splits one CSV line, honouring double quotes. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function lines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
}

const lc = (s: string) => s.trim().toLowerCase();

// ---------------------------------------------------------------- detection

export function detectKind(fileName: string, header: string): Kind | null {
  const h = splitCsvLine(header).map(lc);
  const has = (needle: string) => h.some((c) => c.includes(needle));
  if (has("jenis aktivitas")) return "activity";
  if (has("tahap tidur")) return "sleep";
  if (has("detak jantung")) return "heart_rate";
  if (has("saturasi") || has("spo2") || has("oksigen")) return "spo2";
  if (has("langkah")) return "steps";
  if (has("berat") || has("lemak") || has("weight")) return "body";
  // Header unknown: fall back to the file name.
  const f = lc(fileName);
  if (f.startsWith("langkah")) return "steps";
  if (f.startsWith("detak jantung")) return "heart_rate";
  if (f.startsWith("tidur")) return "sleep";
  if (f.startsWith("saturasi")) return "spo2";
  if (f.startsWith("berat")) return "body";
  return null;
}

/** Files Health Sync writes that carry no CSV data for us. */
export function isIgnoredFile(fileName: string): boolean {
  return /\.(fit|tcx|gpx|kml)$/i.test(fileName) || !/\.csv$/i.test(fileName);
}

export type Granularity = "daily" | "weekly" | "monthly" | "activity" | "unknown";

/** `Langkah 2026.01.21 …` daily, `Langkah 03-2026 …` weekly, `Langkah November 2026 …` monthly. */
export function granularity(fileName: string): Granularity {
  if (/^\S+ \d{4}\.\d{2}\.\d{2} \d{2}\.\d{2}\.csv$/i.test(fileName) && !/huawei health/i.test(fileName)) return "activity";
  if (/\d{4}\.\d{2}\.\d{2}/.test(fileName)) return "daily";
  if (/\b\d{1,2}-\d{4}\b/.test(fileName)) return "weekly";
  if (/(januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember) \d{4}/i.test(fileName)) return "monthly";
  return "unknown";
}

// ---------------------------------------------------------------- parsing

const STAGES = new Set<SleepStage>(["light", "deep", "rem", "awake"]);

export function parseFile(fileName: string, text: string): ParseResult {
  const batch = emptyBatch();
  const warnings: string[] = [];
  if (isIgnoredFile(fileName)) return { kind: null, batch, warnings };

  const ls = lines(text);
  if (ls.length === 0) return { kind: null, batch, warnings: [`${fileName}: empty file`] };
  const header = splitCsvLine(ls[0]!).map(lc);
  const kind = detectKind(fileName, ls[0]!);
  if (!kind) return { kind: null, batch, warnings: [`${fileName}: unknown header "${ls[0]}"`] };

  const col = (...needles: string[]) => header.findIndex((c) => needles.some((n) => c.includes(n)));
  const iTs = col("tanggal");
  const bad = (row: number, why: string) => warnings.push(`${fileName}:${row + 1}: ${why}`);

  for (let r = 1; r < ls.length; r++) {
    const cells = splitCsvLine(ls[r]!);
    const ts = normalizeTs(cells[iTs] ?? "");
    if (!ts) { bad(r, `bad timestamp "${cells[iTs]}"`); continue; }

    switch (kind) {
      case "steps": {
        const v = num(cells[col("langkah")]);
        if (v === null || v < 0) { bad(r, "bad steps"); break; }
        batch.steps.push({ ts, steps: Math.round(v) });
        break;
      }
      case "heart_rate": {
        const v = num(cells[col("detak jantung")]);
        if (v === null || v < 25 || v > 250) { bad(r, `bpm out of range: ${cells[col("detak jantung")]}`); break; }
        batch.heart_rate.push({ ts, bpm: Math.round(v) });
        break;
      }
      case "spo2": {
        const v = num(cells[col("saturasi", "spo2", "oksigen")]);
        if (v === null || v < 50 || v > 100) { bad(r, "spo2 out of range"); break; }
        batch.spo2.push({ ts, pct: v });
        break;
      }
      case "sleep": {
        const dur = num(cells[col("durasi")]);
        const stage = lc(cells[col("tahap")] ?? "") as SleepStage;
        if (dur === null || dur <= 0) { bad(r, "bad sleep duration"); break; }
        if (!STAGES.has(stage)) { bad(r, `unknown sleep stage "${stage}"`); break; }
        batch.sleep.push({ start_ts: ts, duration_s: Math.round(dur), stage });
        break;
      }
      case "activity": {
        const type = str(cells[col("jenis aktivitas")]);
        if (!type) { bad(r, "activity without type"); break; }
        const int = (v: number | null) => (v === null ? null : Math.round(v));
        const zeroToNull = (v: number | null) => (v === 0 ? null : v);
        batch.activities.push({
          type: type.toUpperCase(),
          name: str(cells[col("nama aktivitas")]),
          start_ts: ts,
          elapsed_s: int(num(cells[col("waktu berlalu")])),
          active_s: int(num(cells[col("waktu aktif")])),
          distance_km: num(cells[col("jarak")]),
          kcal: num(cells[col("kalori")]),
          steps: int(num(cells[header.indexOf("langkah")])),
          hr_avg: zeroToNull(int(num(cells[col("detak jantung rata-rata")]))),
          hr_max: zeroToNull(int(num(cells[col("detak jantung maksimum")]))),
          source_app: str(cells[col("aplikasi sumber")]),
        });
        break;
      }
      case "body": {
        const pick = (...n: string[]) => { const i = col(...n); return i < 0 ? null : num(cells[i]); };
        const row: BodyRow = {
          ts,
          weight_kg: pick("berat", "weight"),
          body_fat_pct: pick("lemak", "fat"),
          bmi: pick("bmi"),
          muscle_kg: pick("otot", "muscle"),
          bone_kg: pick("tulang", "bone"),
          water_pct: pick("air", "water"),
        };
        if (row.weight_kg !== null && (row.weight_kg < 20 || row.weight_kg > 300)) { bad(r, "weight out of range"); break; }
        if (row.weight_kg === null && row.body_fat_pct === null) { bad(r, "no body values"); break; }
        batch.body.push(row);
        break;
      }
    }
  }

  dedupe(batch);
  return { kind, batch, warnings };
}

/** Keeps the last row for each primary key. */
export function dedupe(b: Batch): void {
  const last = <T>(rows: T[], key: (r: T) => string) => [...new Map(rows.map((r) => [key(r), r])).values()];
  b.steps = last(b.steps, (r) => r.ts);
  b.heart_rate = last(b.heart_rate, (r) => r.ts);
  b.spo2 = last(b.spo2, (r) => r.ts);
  b.sleep = last(b.sleep, (r) => r.start_ts);
  b.activities = last(b.activities, (r) => activityId(r));
  b.body = last(b.body, (r) => r.ts);
}

export function activityId(a: Pick<ActivityRow, "type" | "start_ts">): string {
  return `${a.type}_${a.start_ts.replace(/[-: ]/g, "")}`;
}

/** Merges batches (later wins on duplicate keys). */
export function mergeBatches(...bs: Batch[]): Batch {
  const out = emptyBatch();
  for (const b of bs) for (const k of Object.keys(out) as (keyof Batch)[]) (out[k] as unknown[]).push(...b[k]);
  dedupe(out);
  return out;
}

/** Splits a batch into chunks of at most `max` rows, for request-size limits. */
export function chunkBatch(b: Batch, max = 5000): Batch[] {
  const chunks: Batch[] = [];
  let cur = emptyBatch();
  let n = 0;
  for (const k of Object.keys(b) as (keyof Batch)[]) {
    for (const row of b[k] as unknown[]) {
      (cur[k] as unknown[]).push(row);
      if (++n >= max) { chunks.push(cur); cur = emptyBatch(); n = 0; }
    }
  }
  if (n > 0) chunks.push(cur);
  return chunks;
}
