import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dashboardData } from "../src/dashboard-data";
import type { Env } from "../src/env";
import worker from "../src/index";

const ORIGIN = "https://w.test";
const webEnv = (): Env => ({ ...env, GITHUB_CLIENT_ID: "gh-id", GITHUB_CLIENT_SECRET: "gh-secret", ALLOWED_GITHUB_LOGIN: "Owner" });
const send = (path: string, init: RequestInit = {}, e: Env = webEnv()) =>
  worker.fetch(new Request(new URL(path, ORIGIN), { redirect: "manual", ...init }), e, createExecutionContext());
const cookies = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

let githubUser = "owner";
let exchanged: URLSearchParams | undefined;
beforeEach(() => {
  githubUser = "owner";
  exchanged = undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://github.com/")) { exchanged = init!.body as URLSearchParams; return Response.json({ access_token: "gh-token" }); }
    return Response.json({ id: 7, login: githubUser });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function login() {
  const start = await send("/login");
  const github = new URL(start.headers.get("location")!);
  return { github, start, back: await send(`/callback/web?code=abc&state=${github.searchParams.get("state")}`, { headers: { cookie: cookies(start) } }) };
}
const session = async () => ({ cookie: /__Host-dash=[^;]+/.exec(cookies((await login()).back))![0] });

describe("dashboard login", () => {
  it("shows only the login page and no data without a session", async () => {
    const page = await send("/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Masuk dengan GitHub");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect((await send("/web/data")).status).toBe(401);
    expect((await send("/web/data", { headers: { cookie: "__Host-dash=guess" } })).status).toBe(401);
    expect((await send("/web/data", { headers: { authorization: "Bearer test-token" } })).status).toBe(401);
  });

  it("lets the owner in and serves the dashboard", async () => {
    const { github, start, back } = await login();
    expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(github.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback/web`);
    expect(github.searchParams.get("scope")).toBeNull();
    expect(exchanged!.get("code_verifier")).toBe(cookies(start).split(".")[1]);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("/");
    const set = back.headers.getSetCookie().find((c) => c.startsWith("__Host-dash="))!;
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax"]) expect(set).toContain(flag);

    const headers = { cookie: cookies(back) };
    const page = await send("/", { headers });
    const nonce = /script-src 'nonce-([^']+)'/.exec(page.headers.get("content-security-policy")!)![1];
    const body = await page.text();
    expect(body).toContain(`<script nonce="${nonce}">`);
    expect(body).not.toContain("__NONCE__");
    expect((await send("/web/data?days=7", { headers })).status).toBe(200);
    expect((await send("/web/data?days=9999", { headers })).status).toBe(400);
    const stored = await env.OAUTH_KV!.list({ prefix: "web-session:" });
    expect(JSON.stringify(stored)).not.toContain(headers.cookie.split("__Host-dash=")[1]);
  });

  it("refuses another GitHub account", async () => {
    githubUser = "someone-else";
    const { back } = await login();
    expect(back.status).toBe(403);
    expect(cookies(back)).not.toContain("__Host-dash=");
  });

  it("refuses a callback this browser did not start", async () => {
    const start = await send("/login");
    expect((await send("/callback/web?code=abc&state=wrong", { headers: { cookie: cookies(start) } })).status).toBe(400);
    expect((await send("/callback/web?code=abc&state=")).status).toBe(400);
    expect(exchanged).toBeUndefined();
  });

  it("ends sessions on logout and when the allowed login changes", async () => {
    const headers = await session();
    expect((await send("/web/data", { headers }, { ...webEnv(), ALLOWED_GITHUB_LOGIN: "new" })).status).toBe(401);
    expect((await send("/logout", { method: "POST", headers: { ...headers, origin: "https://evil.example" } })).status).toBe(403);
    expect((await send("/web/data", { headers })).status).toBe(200);
    expect((await send("/logout", { method: "POST", headers: { ...headers, origin: ORIGIN } })).status).toBe(303);
    expect((await send("/web/data", { headers })).status).toBe(401);
  });

  it("is off until every secret is set", async () => {
    expect((await send("/", {}, { ...webEnv(), GITHUB_CLIENT_SECRET: undefined })).status).toBe(401);
  });
});

describe("dashboard data", () => {
  it("matches daily_summary, fills missing days and includes the previous period", async () => {
    const hr = Array.from({ length: 40 }, (_, i) => `('2026-01-15 03:${String(i).padStart(2, "0")}:00', ${50 + i}, 't')`).join(",");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO steps VALUES ('2026-01-15 08:00:00', 30, 't'), ('2026-01-15 09:00:00', 12, 't'), ('2026-01-05 09:00:00', 7, 't'), ('2025-12-01 08:00:00', 99, 't')"),
      env.DB.prepare(`INSERT INTO heart_rate VALUES ${hr}, ('2026-01-15 12:00:00', 150, 't')`),
      env.DB.prepare("INSERT INTO sleep_sessions VALUES ('2026-01-14 23:00:00','2026-01-15 05:00:00','2026-01-15',0,12000,6000,3000,600,21000), ('2026-01-16 13:00:00','2026-01-16 14:00:00','2026-01-16',1,3600,0,0,0,3600)"),
      env.DB.prepare("INSERT INTO activities (id, type, start_ts, elapsed_s, source) VALUES ('T1', 'TENNIS', '2026-01-15 10:00:00', 3600, 't')"),
    ]);
    // 18:00 UTC on the 16th is already the 17th in Jakarta.
    const d = await dashboardData(env.DB, 7, new Date("2026-01-16T18:00:00Z"));
    expect(d.today).toBe("2026-01-17");
    expect(d.daily.map((r) => r.day)).toEqual(Array.from({ length: 14 }, (_, i) => `2026-01-${String(i + 4).padStart(2, "0")}`));
    const day = d.daily.find((r) => r.day === "2026-01-15")!;
    const view = await env.DB.prepare("SELECT steps, hr_avg, hr_min, hr_max, resting_hr, night_sleep_min, deep_min, rem_min FROM daily_summary WHERE day = '2026-01-15'").first();
    expect(day).toMatchObject(view!);
    expect(day).toMatchObject({ steps: 42, night_sleep_min: 350, light_min: 200 });
    expect(d.daily.find((r) => r.day === "2026-01-05")).toMatchObject({ steps: 7 });
    expect(d.daily.find((r) => r.day === "2026-01-16")).toMatchObject({ night_sleep_min: null, nap_min: 60 });
    expect(d.activities).toMatchObject([{ type: "TENNIS", minutes: 60, day: "2026-01-15" }]);
    expect(d.last_reading).toBe("2026-01-15 12:00:00");
  });
});
