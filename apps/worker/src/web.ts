import { githubLogin, mcpConfigured, randomToken, s256 } from "./auth";
import dashboard from "./dashboard.html";
import { dashboardData, RANGES } from "./dashboard-data";
import type { Env } from "./env";

/** The dashboard website. GitHub accepts redirect URLs below the app's registered `/callback`. */
const CALLBACK = "/callback/web";
const PATHS = new Set(["/", "/login", CALLBACK, "/logout", "/web/data"]);
const SESSION = "__Host-dash";
const LOGIN = "__Host-dash-login";
const SESSION_S = 30 * 86400;

export const isWebPath = (path: string) => PATHS.has(path);
export const webConfigured = mcpConfigured;

const cookie = (name: string, value: string, maxAge: number) => `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
}
/** KV holds only a hash, so reading KV does not give anyone a usable session. */
const sessionKey = async (token: string) => `web-session:${await s256(token)}`;
const isOwner = (login: string | undefined | null, env: Env) => Boolean(login) && login!.toLowerCase() === env.ALLOWED_GITHUB_LOGIN!.toLowerCase();

async function signedIn(req: Request, env: Env): Promise<boolean> {
  const token = readCookie(req, SESSION);
  // Compared on every request, so changing the allowed login ends sessions already issued.
  return Boolean(token) && isOwner(await env.OAUTH_KV!.get(await sessionKey(token!)), env);
}

function html(body: string, status = 200, cookies: string[] = []): Response {
  const nonce = randomToken();
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "strict-transport-security": "max-age=31536000",
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
  });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(body.replaceAll("__NONCE__", nonce), { status, headers });
}

function redirect(location: string, cookies: string[] = [], status = 302): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status, headers });
}

/** `message` is always one of the fixed texts below, never request data. */
const loginPage = (message = "", status = 200, cookies: string[] = []) => html(`<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Kebugaran harian</title><link rel="icon" href="data:,">
<style nonce="__NONCE__">
:root{color-scheme:light dark}body{margin:0;min-height:100svh;display:grid;place-items:center;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:light-dark(#f9f9f9,#0b0b0b);color:light-dark(#191919,#efefef)}
main{padding:24px;max-width:22rem}h1{font-size:24px;line-height:1.25;margin:0 0 8px}p{margin:0 0 20px;color:light-dark(#666,#9c9c9c)}.error{color:inherit;font-weight:600}
a{display:inline-block;padding:11px 18px;border-radius:8px;background:light-dark(#191919,#efefef);color:light-dark(#fff,#191919);text-decoration:none;font-weight:600}a:focus-visible{outline:2px solid #338ced;outline-offset:3px}
</style></head><body><main><h1>Kebugaran harian</h1>${message ? `<p class="error" role="alert">${message}</p>` : ""}
<p>Data ini pribadi. Masuk dengan akun GitHub pemiliknya.</p><a href="/login">Masuk dengan GitHub</a></main></body></html>`, status, cookies);

async function startLogin(url: URL, env: Env): Promise<Response> {
  const state = randomToken();
  const verifier = randomToken();
  const github = new URL("https://github.com/login/oauth/authorize");
  github.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID!, redirect_uri: url.origin + CALLBACK, state,
    code_challenge: await s256(verifier), code_challenge_method: "S256", allow_signup: "false",
  }).toString();
  return redirect(github.href, [cookie(LOGIN, `${state}.${verifier}`, 600)]);
}

async function finishLogin(req: Request, url: URL, env: Env): Promise<Response> {
  const clear = cookie(LOGIN, "", 0);
  const [state, verifier] = (readCookie(req, LOGIN) ?? "").split(".");
  if (!state || !verifier || url.searchParams.get("state") !== state) return loginPage("Sesi login sudah kedaluwarsa. Coba lagi.", 400, [clear]);
  const code = url.searchParams.get("code");
  if (!code) return loginPage("Login dibatalkan.", 400, [clear]);
  let login: string;
  try {
    ({ login } = await githubLogin(code, verifier, url.origin + CALLBACK, env));
  } catch (e) {
    console.error(e);
    return loginPage("GitHub tidak bisa memproses login ini. Coba lagi.", 502, [clear]);
  }
  if (!isOwner(login, env)) return loginPage("Akun GitHub ini tidak punya akses.", 403, [clear]);
  const token = randomToken();
  await env.OAUTH_KV!.put(await sessionKey(token), login, { expirationTtl: SESSION_S });
  return redirect("/", [clear, cookie(SESSION, token, SESSION_S)]);
}

export async function handleWeb(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const route = `${req.method} ${url.pathname}`;
  if (route === "GET /") return (await signedIn(req, env)) ? html(dashboard) : loginPage();
  if (route === "GET /login") return startLogin(url, env);
  if (route === `GET ${CALLBACK}`) return finishLogin(req, url, env);
  if (route === "POST /logout") {
    if (req.headers.get("origin") !== url.origin) return new Response("forbidden", { status: 403 });
    const token = readCookie(req, SESSION);
    if (token) await env.OAUTH_KV!.delete(await sessionKey(token));
    return redirect("/", [cookie(SESSION, "", 0)], 303);
  }
  if (route === "GET /web/data") {
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
    if (!(await signedIn(req, env))) return Response.json({ error: "unauthorized" }, { status: 401, headers });
    const days = Number(url.searchParams.get("days") ?? "30");
    if (!RANGES.includes(days)) return Response.json({ error: `days must be one of ${RANGES.join(", ")}` }, { status: 400, headers });
    return Response.json(await dashboardData(env.DB, days), { headers });
  }
  return new Response("not found", { status: 404 });
}
