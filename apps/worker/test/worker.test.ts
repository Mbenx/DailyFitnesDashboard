import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { groupSessions, segmentEnd } from "../src/sleep";

const call = (path: string, init: RequestInit = {}, token: string | null = "test-token") =>
  worker.fetch(
    new Request(`https://w.test${path}`, {
      ...init,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers as Record<string, string>) },
    }),
    env,
    createExecutionContext(),
  );

const postJson = (body: unknown) => call("/ingest", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const postCsv = (fileName: string, csv: string) =>
  call("/ingest", { method: "POST", body: csv, headers: { "content-type": "text/csv", "x-file-name": encodeURIComponent(fileName) } });
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

const NIGHT = `Tanggal,Waktu,Durasi dalam detik,Tahap tidur
2026.01.16 13:00:00,13:00:00,3600,light
2026.01.16 22:00:00,22:00:00,300,awake
2026.01.16 22:05:00,22:05:00,1500,light
2026.01.16 22:30:00,22:30:00,1200,deep
2026.01.16 22:50:00,22:50:00,3600,light
2026.01.16 23:50:00,23:50:00,1200,deep
2026.01.17 00:10:00,00:10:00,600,rem
2026.01.17 00:20:00,00:20:00,2400,light
2026.01.17 01:00:00,01:00:00,7200,light
2026.01.17 03:00:00,03:00:00,1800,rem
`;

describe("auth", () => {
  it("/health is public", async () => {
    expect((await call("/health", {}, null)).status).toBe(200);
  });
  it("rejects missing or wrong token", async () => {
    expect((await call("/api/daily", {}, null)).status).toBe(401);
    expect((await call("/api/daily", {}, "nope")).status).toBe(401);
  });
});

describe("/ingest", () => {
  it("accepts a JSON batch and is idempotent", async () => {
    const body = {
      source: "test",
      steps: [{ ts: "2026-01-15 08:00:00", steps: 10 }, { ts: "2026-01-15 08:01:00", steps: 20 }],
      heart_rate: [{ ts: "2026-01-15 03:00:00", bpm: 60 }, { ts: "2026-01-15 15:00:00", bpm: 90 }],
      activities: [{ type: "tennis", start_ts: "2026-01-15 10:00:00", elapsed_s: 3600, kcal: 300, hr_avg: 140, hr_max: 160 }],
      body: [{ ts: "2026-01-15 06:10:00", weight_kg: 70.5, body_fat_pct: 20.5 }],
    };
    const r1 = await postJson(body);
    expect(r1.status).toBe(200);
    await postJson(body);
    expect(await count("steps")).toBe(2);
    expect(await count("heart_rate")).toBe(2);
    expect(await count("activities")).toBe(1);

    const daily = (await (await call("/api/daily?from=2026-01-15&to=2026-01-15")).json()) as { rows: Record<string, unknown>[] };
    expect(daily.rows[0]).toMatchObject({ day: "2026-01-15", steps: 30, hr_avg: 75, resting_hr: 60, activities: 1, activity_kcal: 300, weight_kg: 70.5 });

    const acts = (await (await call("/api/activities?from=2026-01-15&to=2026-01-15")).json()) as { rows: Record<string, unknown>[] };
    expect(acts.rows[0]).toMatchObject({ id: "TENNIS_20260115100000", type: "TENNIS", source: "test" });
  });

  it("updates a value on re-ingest (last write wins)", async () => {
    await postJson({ steps: [{ ts: "2026-01-15 08:00:00", steps: 10 }] });
    await postJson({ steps: [{ ts: "2026-01-15 08:00:00", steps: 12 }] });
    expect((await env.DB.prepare("SELECT steps FROM steps WHERE ts = ?").bind("2026-01-15 08:00:00").first<{ steps: number }>())!.steps).toBe(12);
  });

  it("rejects invalid JSON rows with 400", async () => {
    const r = await postJson({ heart_rate: [{ ts: "2026.01.15 03:00:00", bpm: 60 }] });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/heart_rate\.0\.ts/);
  });

  it("accepts a raw Health Sync CSV and builds sleep sessions", async () => {
    const r = await postCsv("Tidur 03-2026 Huawei Health.csv", NIGHT);
    expect(r.status).toBe(200);
    const res = (await r.json()) as { sleep_sessions: number };
    expect(res.sleep_sessions).toBe(2); // nap + night

    const { results } = await env.DB.prepare("SELECT * FROM sleep_sessions ORDER BY start_ts").all<Record<string, number | string>>();
    expect(results[0]).toMatchObject({ start_ts: "2026-01-16 13:00:00", is_nap: 1, sleep_date: "2026-01-16" });
    expect(results[1]).toMatchObject({ start_ts: "2026-01-16 22:00:00", end_ts: "2026-01-17 03:30:00", sleep_date: "2026-01-17", is_nap: 0, awake_s: 300, deep_s: 2400, rem_s: 2400 });

    const daily = (await (await call("/api/daily?from=2026-01-16&to=2026-01-17")).json()) as { rows: Record<string, unknown>[] };
    const d17 = daily.rows.find((r) => r.day === "2026-01-17")!;
    expect(d17.night_sleep_min).toBe((1500 + 1200 + 3600 + 1200 + 600 + 2400 + 7200 + 1800) / 60);
    expect(daily.rows.find((r) => r.day === "2026-01-16")!.nap_min).toBe(60);
  });

  it("CSV upload needs X-File-Name", async () => {
    const r = await call("/ingest", { method: "POST", body: NIGHT, headers: { "content-type": "text/csv" } });
    expect(r.status).toBe(400);
  });

  it("logs every ingest", async () => {
    await postJson({ steps: [{ ts: "2026-01-15 08:00:00", steps: 10 }] });
    const log = (await (await call("/api/ingest-log")).json()) as { rows: { rows_in: number }[] };
    expect(log.rows[0]!.rows_in).toBe(1);
  });

  it("handles more rows than fit in one statement", async () => {
    const steps = Array.from({ length: 1200 }, (_, i) => ({ ts: segmentEnd("2026-11-01 00:00:00", i * 60), steps: 1 }));
    expect((await postJson({ steps })).status).toBe(200);
    expect(await count("steps")).toBe(1200);
  });
});

describe("groupSessions", () => {
  it("splits on gaps longer than an hour", () => {
    const seg = (start_ts: string, duration_s: number, stage: "light" | "deep" = "light") => ({ start_ts, end_ts: segmentEnd(start_ts, duration_s), duration_s, stage });
    const s = groupSessions([seg("2026-01-17 00:00:00", 3600), seg("2026-01-17 01:30:00", 600, "deep"), seg("2026-01-17 03:00:00", 600)]);
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({ light_s: 3600, deep_s: 600, asleep_s: 4200 });
  });
});
