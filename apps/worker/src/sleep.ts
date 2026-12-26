import { addSeconds, type SleepStage } from "@dfd/healthsync-parser";

export interface Segment { start_ts: string; end_ts: string; duration_s: number; stage: SleepStage }

export interface SleepSession {
  start_ts: string;
  end_ts: string;
  sleep_date: string;
  is_nap: 0 | 1;
  light_s: number;
  deep_s: number;
  rem_s: number;
  awake_s: number;
  asleep_s: number;
}

/** A gap longer than this between segments starts a new session. */
export const SESSION_GAP_S = 60 * 60;
/** Sessions shorter than this that start in the daytime count as naps. */
export const NAP_MAX_S = 3 * 60 * 60;

const secondsBetween = (a: string, b: string) =>
  (Date.parse(b.replace(" ", "T") + "Z") - Date.parse(a.replace(" ", "T") + "Z")) / 1000;

/** Groups sleep stage segments (any order) into sessions. */
export function groupSessions(segments: Segment[]): SleepSession[] {
  const sorted = [...segments].sort((a, b) => a.start_ts.localeCompare(b.start_ts));
  const sessions: SleepSession[] = [];
  let cur: SleepSession | null = null;

  for (const s of sorted) {
    if (!cur || secondsBetween(cur.end_ts, s.start_ts) > SESSION_GAP_S) {
      cur = { start_ts: s.start_ts, end_ts: s.end_ts, sleep_date: "", is_nap: 0, light_s: 0, deep_s: 0, rem_s: 0, awake_s: 0, asleep_s: 0 };
      sessions.push(cur);
    }
    if (s.end_ts > cur.end_ts) cur.end_ts = s.end_ts;
    cur[`${s.stage}_s`] += s.duration_s;
  }

  for (const c of sessions) {
    c.asleep_s = c.light_s + c.deep_s + c.rem_s;
    c.sleep_date = c.end_ts.slice(0, 10);
    const hour = Number(c.start_ts.slice(11, 13));
    c.is_nap = c.asleep_s < NAP_MAX_S && hour >= 9 && hour < 18 ? 1 : 0;
  }
  return sessions;
}

export const segmentEnd = (start_ts: string, duration_s: number) => addSeconds(start_ts, duration_s);

/**
 * Rebuilds sleep_sessions from all segments. A night has ~30 segments, so even
 * years of data stay small, and a full rebuild avoids edge cases with sessions
 * that cross the boundary of a partial window.
 */
export async function rebuildSleepSessions(db: D1Database): Promise<number> {
  const { results } = await db
    .prepare("SELECT start_ts, end_ts, duration_s, stage FROM sleep_segments ORDER BY start_ts")
    .all<Segment>();
  const sessions = groupSessions(results);

  const stmts: D1PreparedStatement[] = [db.prepare("DELETE FROM sleep_sessions")];
  for (const s of sessions) {
    stmts.push(
      db.prepare(
        `INSERT INTO sleep_sessions (start_ts,end_ts,sleep_date,is_nap,light_s,deep_s,rem_s,awake_s,asleep_s)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).bind(s.start_ts, s.end_ts, s.sleep_date, s.is_nap, s.light_s, s.deep_s, s.rem_s, s.awake_s, s.asleep_s),
    );
  }
  await db.batch(stmts); // one transaction: readers never see an empty table
  return sessions.length;
}
