import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";

const ORIGIN = "https://w.test";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const mcpEnv = (): Env => ({ ...env, GITHUB_CLIENT_ID: "gh-id", GITHUB_CLIENT_SECRET: "gh-secret", ALLOWED_GITHUB_LOGIN: "Owner" });
const send = (path: string, init: RequestInit = {}, e: Env = mcpEnv()) =>
  worker.fetch(new Request(new URL(path, ORIGIN), { redirect: "manual", ...init }), e, createExecutionContext());
const cookies = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const register = (uri: string) => send("/oauth/register", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Claude <b>", redirect_uris: [uri], token_endpoint_auth_method: "none" }),
});

const realFetch = globalThis.fetch;
let githubUser = "owner";
beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://github.com/login/oauth/access_token")) return Response.json({ access_token: "gh-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 7, login: githubUser });
    return realFetch(input, init);
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Walks the whole login and returns the redirect back to Claude plus what the token call needs. */
async function login(user: string) {
  githubUser = user;
  const { client_id } = (await (await register(CALLBACK)).json()) as { client_id: string };
  const verifier = "v".repeat(50);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: CALLBACK, state: "st", scope: "health:read",
    code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`,
  });
  const page = await send(`/authorize?${query}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).not.toContain("Claude <b>");
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  const toGithub = await send(`/authorize?${query}`, {
    method: "POST", headers: { cookie: cookies(page), origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  expect(toGithub.status).toBe(302);
  const github = new URL(toGithub.headers.get("location")!);
  expect(github.origin).toBe("https://github.com");
  const back = await send(`/callback?code=abc&state=${encodeURIComponent(github.searchParams.get("state")!)}`, { headers: { cookie: cookies(toGithub) } });
  expect(back.status).toBe(302);
  return { redirect: new URL(back.headers.get("location")!), client_id, verifier };
}

async function accessToken() {
  const { redirect, client_id, verifier } = await login("owner");
  const res = await send("/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: redirect.searchParams.get("code")!, client_id, redirect_uri: CALLBACK,
      code_verifier: verifier, resource: `${ORIGIN}/mcp`,
    }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

const rpc = async (token: string, method: string, params: unknown, e = mcpEnv()) => send("/mcp", {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
}, e);

describe("MCP login", () => {
  it("answers 401 with discovery metadata when there is no token", async () => {
    const r = await send("/mcp", { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
    expect((await send("/.well-known/oauth-authorization-server")).status).toBe(200);
  });

  it("does not accept the ingest token", async () => {
    expect((await rpc("test-token", "tools/list", {})).status).toBe(401);
  });

  it("is off until every secret is set", async () => {
    expect((await send("/.well-known/oauth-authorization-server", {}, { ...mcpEnv(), ALLOWED_GITHUB_LOGIN: undefined })).status).toBe(401);
  });

  it("only registers Claude's callback", async () => {
    expect((await register("https://evil.example/cb")).status).toBe(400);
  });

  it("refuses any other GitHub account", async () => {
    const { redirect } = await login("someone-else");
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
  });
});

describe("MCP tools", () => {
  it("lists tools and reads data for the owner", async () => {
    const token = await accessToken();
    const list = (await (await rpc(token, "tools/list", {})).json()) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name).sort()).toEqual(["daily_summary", "get_schema", "heart_rate_during", "list_activities", "query"]);

    await env.DB.batch([
      env.DB.prepare("INSERT INTO steps VALUES ('2026-01-15 08:00:00', 30, 't')"),
      env.DB.prepare("INSERT INTO heart_rate VALUES ('2026-01-15 10:00:00', 100, 't'), ('2026-01-15 10:30:00', 140, 't'), ('2026-01-15 12:00:00', 70, 't')"),
      env.DB.prepare("INSERT INTO activities (id, type, start_ts, elapsed_s, source) VALUES ('T1', 'TENNIS', '2026-01-15 10:00:20', 3600, 't')"),
    ]);
    const call = async (name: string, args: unknown) =>
      ((await (await rpc(token, "tools/call", { name, arguments: args })).json()) as { result: { isError?: boolean; structuredContent: { columns: string[]; rows: Record<string, unknown>[] } } }).result;

    const day = await call("daily_summary", { from: "2026-01-15", to: "2026-01-15" });
    expect(day.structuredContent.rows[0]).toMatchObject({ day: "2026-01-15", steps: 30, activities: 1 });
    expect((await call("query", { sql: "SELECT steps FROM steps WHERE steps > ?", params: [10] })).structuredContent).toEqual({ columns: ["steps"], rows: [{ steps: 30 }] });
    expect((await call("query", { sql: "DELETE FROM steps" })).isError).toBe(true);
    expect((await call("heart_rate_during", { activity_id: "T1" })).structuredContent.rows).toHaveLength(2);
    expect((await call("list_activities", { from: "2026-01-01", to: "2026-01-31", type: "tennis" })).structuredContent.rows).toHaveLength(1);
    const schema = (await call("get_schema", {})).structuredContent.rows.map((r) => r.name);
    expect(schema).toContain("daily_summary");
    expect(schema).not.toContain("kv");

    expect((await rpc(token, "tools/list", {}, { ...mcpEnv(), ALLOWED_GITHUB_LOGIN: "new-owner" })).status).toBe(403);
  });
});
