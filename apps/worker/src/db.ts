import { activityId, batchSize, type Batch } from "@dfd/healthsync-parser";
import { rebuildSleepSessions, segmentEnd } from "./sleep";

/** D1 allows at most 100 bound parameters per statement. */
const MAX_PARAMS = 100;
/**
 * Statements per db.batch() call. A batch is one query against the
 * per-invocation limit (50 on Free) and runs as one transaction.
 */
const MAX_STMTS = 200;

interface TableSpec<R> {
  table: string;
  cols: string[];
  key: string;
  values: (r: R, source: string) => unknown[];
}

function upsertStatements<R>(db: D1Database, spec: TableSpec<R>, rows: R[], source: string): D1PreparedStatement[] {
  const perStmt = Math.max(1, Math.floor(MAX_PARAMS / spec.cols.length));
  const placeholders = `(${spec.cols.map(() => "?").join(",")})`;
  const updates = spec.cols.filter((c) => c !== spec.key).map((c) => `${c}=excluded.${c}`).join(",");
  // Rewriting identical rows would still count against D1's daily write quota.
  const changed = spec.cols.filter((c) => c !== spec.key && c !== "source").map((c) => `${spec.table}.${c} IS NOT excluded.${c}`).join(" OR ");
  const out: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += perStmt) {
    const slice = rows.slice(i, i + perStmt);
    const sql = `INSERT INTO ${spec.table} (${spec.cols.join(",")}) VALUES ${slice.map(() => placeholders).join(",")}
                 ON CONFLICT(${spec.key}) DO UPDATE SET ${updates} WHERE ${changed}`;
    out.push(db.prepare(sql).bind(...slice.flatMap((r) => spec.values(r, source))));
  }
  return out;
}

export interface UpsertResult {
  rows_in: number;
  upserted: Record<keyof Batch, number>;
  sleep_sessions: number | null;
}

/** Idempotent upsert of a parsed batch. Re-sending the same data changes nothing. */
export async function upsertBatch(db: D1Database, b: Batch, source: string): Promise<UpsertResult> {
  const stmts = [
    ...upsertStatements(db, { table: "steps", cols: ["ts", "steps", "source"], key: "ts", values: (r, s) => [r.ts, r.steps, s] }, b.steps, source),
    ...upsertStatements(db, { table: "heart_rate", cols: ["ts", "bpm", "source"], key: "ts", values: (r, s) => [r.ts, r.bpm, s] }, b.heart_rate, source),
    ...upsertStatements(db, { table: "spo2", cols: ["ts", "pct", "source"], key: "ts", values: (r, s) => [r.ts, r.pct, s] }, b.spo2, source),
    ...upsertStatements(db, {
      table: "sleep_segments", cols: ["start_ts", "end_ts", "duration_s", "stage", "source"], key: "start_ts",
      values: (r, s) => [r.start_ts, segmentEnd(r.start_ts, r.duration_s), r.duration_s, r.stage, s],
    }, b.sleep, source),
    ...upsertStatements(db, {
      table: "activities",
      cols: ["id", "type", "name", "start_ts", "elapsed_s", "active_s", "distance_km", "kcal", "steps", "hr_avg", "hr_max", "source_app", "source"],
      key: "id",
      values: (r, s) => [activityId(r), r.type, r.name, r.start_ts, r.elapsed_s, r.active_s, r.distance_km, r.kcal, r.steps, r.hr_avg, r.hr_max, r.source_app, s],
    }, b.activities, source),
    ...upsertStatements(db, {
      table: "body_composition", cols: ["ts", "weight_kg", "body_fat_pct", "bmi", "muscle_kg", "bone_kg", "water_pct", "source"], key: "ts",
      values: (r, s) => [r.ts, r.weight_kg, r.body_fat_pct, r.bmi, r.muscle_kg, r.bone_kg, r.water_pct, s],
    }, b.body, source),
  ];

  for (let i = 0; i < stmts.length; i += MAX_STMTS) await db.batch(stmts.slice(i, i + MAX_STMTS));

  const sleep_sessions = b.sleep.length > 0 ? await rebuildSleepSessions(db) : null;
  return {
    rows_in: batchSize(b),
    upserted: {
      steps: b.steps.length, heart_rate: b.heart_rate.length, spo2: b.spo2.length,
      sleep: b.sleep.length, activities: b.activities.length, body: b.body.length,
    },
    sleep_sessions,
  };
}

export async function logIngest(db: D1Database, source: string, fileName: string | null, rowsIn: number, rowsUpserted: number, warnings: number) {
  await db
    .prepare("INSERT INTO ingest_log (source, file_name, rows_in, rows_upserted, warnings) VALUES (?,?,?,?,?)")
    .bind(source, fileName, rowsIn, rowsUpserted, warnings)
    .run();
}

export async function kvGet(db: D1Database, key: string): Promise<string | null> {
  const r = await db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

export async function kvSet(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}
