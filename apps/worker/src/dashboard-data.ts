export const RANGES = [7, 30, 90];

const DAY_MS = 86400_000;
type Row = Record<string, string | number | null>;

/**
 * Data for the dashboard: the chosen range plus the same length before it, for comparison.
 * Filters the per-minute tables on `ts` rather than using `daily_summary`, whose
 * grouping reads every row ever stored and would eat into D1's daily read quota.
 */
export async function dashboardData(db: D1Database, days: number, now = new Date()) {
  const wib = now.getTime() + 7 * 3600_000;
  const ago = (n: number) => new Date(wib - n * DAY_MS).toISOString().slice(0, 10);
  const from = ago(days * 2 - 1);
  const q = (sql: string) => db.prepare(sql).bind(from);
  const [steps, hr, resting, sleep, weight, activities, last] = await db.batch<Row>([
    q("SELECT date(ts) AS day, SUM(steps) AS steps FROM steps WHERE ts >= ? GROUP BY 1"),
    q("SELECT date(ts) AS day, CAST(ROUND(AVG(bpm)) AS INTEGER) AS hr_avg, MIN(bpm) AS hr_min, MAX(bpm) AS hr_max FROM heart_rate WHERE ts >= ? GROUP BY 1"),
    // Same definition as the daily_resting_hr view.
    q(`SELECT day, CAST(ROUND(AVG(bpm)) AS INTEGER) AS resting_hr FROM (
         SELECT date(ts) AS day, bpm, ROW_NUMBER() OVER (PARTITION BY date(ts) ORDER BY bpm) AS rn
         FROM heart_rate WHERE ts >= ? AND time(ts) < '07:00:00') WHERE rn <= 30 GROUP BY day`),
    q("SELECT day, night_sleep_min, deep_min, light_min, rem_min, nap_min FROM daily_sleep WHERE day >= ?"),
    q("SELECT day, weight_kg FROM daily_body WHERE day >= ? AND weight_kg IS NOT NULL"),
    q(`SELECT date(start_ts) AS day, start_ts, type, CAST(ROUND(COALESCE(elapsed_s, active_s) / 60.0) AS INTEGER) AS minutes, kcal, distance_km, hr_avg, hr_max
       FROM activities WHERE start_ts >= ? ORDER BY start_ts DESC`),
    db.prepare("SELECT MAX(ts) AS ts FROM heart_rate"),
  ]);
  const byDay = new Map<string, Row>();
  for (let n = days * 2 - 1; n >= 0; n--) byDay.set(ago(n), { day: ago(n) });
  for (const set of [steps, hr, resting, sleep, weight]) {
    for (const row of set!.results) {
      const day = byDay.get(String(row.day));
      if (day) Object.assign(day, row);
    }
  }
  // A nap-only day has no night: show it as missing, not as zero sleep.
  for (const d of byDay.values()) if (d.night_sleep_min === 0) d.night_sleep_min = d.deep_min = d.light_min = d.rem_min = null;
  return { days, today: ago(0), last_reading: last!.results[0]?.ts ?? null, daily: [...byDay.values()], activities: activities!.results };
}
