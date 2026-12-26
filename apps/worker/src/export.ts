import { kvGet, kvSet } from "./db";
import { getAccessToken } from "./drive";
import type { Env } from "./env";

const DIGEST_KEY = "summary_digest";
const DAYS = 90;
const COLS = [
  "kind", "day", "steps", "hr_avg", "hr_min", "hr_max", "resting_hr", "night_sleep_min", "deep_min", "light_min", "rem_min",
  "id", "start_ts", "type", "minutes", "kcal",
] as const;

const cell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One CSV with a `kind` column: a "day" row per day and an "activity" row per workout. */
export async function buildSummaryCsv(db: D1Database, now = new Date()): Promise<string> {
  const from = new Date(now.getTime() + 7 * 3600_000 - DAYS * 86400_000).toISOString().slice(0, 10); // WIB
  const [days, activities] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT 'day' AS kind, day, steps, hr_avg, hr_min, hr_max, resting_hr, night_sleep_min, deep_min,
                       night_sleep_min - deep_min - rem_min AS light_min, rem_min
                FROM daily_summary WHERE day >= ? ORDER BY day`).bind(from),
    db.prepare(`SELECT 'activity' AS kind, date(start_ts) AS day, hr_avg, hr_max, id, start_ts, type,
                       CAST(ROUND(COALESCE(elapsed_s, active_s) / 60.0) AS INTEGER) AS minutes, kcal
                FROM activities WHERE date(start_ts) >= ? ORDER BY start_ts DESC`).bind(from),
  ]);
  const rows = [...days!.results, ...activities!.results];
  return [COLS.join(","), ...rows.map((r) => COLS.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

/**
 * Overwrites one existing Drive file with the summary, for dashboards that read
 * Drive instead of the MCP server. The file belongs to the owner and is shared
 * with the service account as Editor, since service accounts have no storage.
 */
export async function exportSummary(env: Env, fetcher: typeof fetch = fetch, now = new Date()): Promise<"off" | "unchanged" | "written"> {
  if (!env.SUMMARY_FILE_ID) return "off";
  const csv = await buildSummaryCsv(env.DB, now);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.SUMMARY_FILE_ID + csv));
  const digest = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if ((await kvGet(env.DB, DIGEST_KEY)) === digest) return "unchanged";
  const token = await getAccessToken(env, fetcher, now, "https://www.googleapis.com/auth/drive");
  const res = await fetcher(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(env.SUMMARY_FILE_ID)}?uploadType=media`, {
    method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "text/csv" }, body: csv,
  });
  if (!res.ok) throw new Error(`Summary upload failed: ${res.status} ${await res.text()}`);
  await kvSet(env.DB, DIGEST_KEY, digest);
  return "written";
}
