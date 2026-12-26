import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildSummaryCsv, exportSummary } from "../src/export";
import { GOOGLE_SERVICE_ACCOUNT } from "./service-account";

const NOW = new Date("2026-01-20T00:00:00Z");
const seed = () => env.DB.batch([
  env.DB.prepare("INSERT INTO steps VALUES ('2026-01-15 08:00:00', 30, 't'), ('2025-01-01 08:00:00', 99, 't')"),
  env.DB.prepare("INSERT INTO activities (id, type, start_ts, elapsed_s, kcal, source) VALUES ('T,1', 'TENNIS', '2026-01-15 10:00:00', 3600, 300, 't')"),
]);

describe("summary export", () => {
  it("writes day and activity rows for the last 90 days", async () => {
    await seed();
    const lines = (await buildSummaryCsv(env.DB, NOW)).trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe("day,2026-01-15,30,,,,,,,,,,,,,");
    expect(lines[2]).toBe('activity,2026-01-15,,,,,,,,,,"T,1",2026-01-15 10:00:00,TENNIS,60,300');
  });

  it("uploads only when something changed", async () => {
    await seed();
    const uploads: string[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("oauth2")) return Response.json({ access_token: "tok" });
      uploads.push(`${init!.method} ${url}`);
      return Response.json({});
    }) as typeof fetch;
    const e = { ...env, GOOGLE_SERVICE_ACCOUNT, SUMMARY_FILE_ID: "file1" };
    expect(await exportSummary({ ...e, SUMMARY_FILE_ID: undefined }, fetcher, NOW)).toBe("off");
    expect(await exportSummary(e, fetcher, NOW)).toBe("written");
    expect(await exportSummary(e, fetcher, NOW)).toBe("unchanged");
    expect(uploads).toEqual(["PATCH https://www.googleapis.com/upload/drive/v3/files/file1?uploadType=media"]);
  });
});
