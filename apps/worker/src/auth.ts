import {
  authorizationErrorRedirect, AuthorizationError, CimdFetchError, OAuthProvider,
  type AuthRequest, type ConsentDescription, type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import type { Env } from "./env";
import { handleMcp } from "./mcp";

const SCOPE = "health:read";
/** Only Claude may receive tokens. Both hosts are Claude's own OAuth callback. */
const REDIRECT_URIS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const OAUTH_PATHS = /^\/(mcp|authorize|callback|oauth\/(token|register)|\.well-known\/.+)$/;

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

export const isAuthPath = (path: string) => OAUTH_PATHS.test(path);
export const mcpConfigured = (env: Env) =>
  Boolean(env.OAUTH_KV && env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.ALLOWED_GITHUB_LOGIN);

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const base64url = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const s256 = async (v: string) => base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer);
const text = (message: string, status: number, headers = new Headers()) => {
  headers.set("content-type", "text/plain; charset=utf-8");
  return new Response(message, { status, headers });
};
const redirect = (location: string, headers: Headers) => {
  headers.set("location", location);
  return new Response(null, { status: 302, headers });
};

function consentPage(d: ConsentDescription, handle: string): string {
  const name = escapeHtml(d.clientName);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Authorize ${name}</title>
<style>body{font:16px/1.5 system-ui;max-width:30rem;margin:4rem auto;padding:0 1rem;color-scheme:light dark}button{font:inherit;padding:.5rem 1rem}</style>
<h1>Allow ${name} to read your fitness data?</h1>
<p>${d.clientDomain ? `Published by <strong>${escapeHtml(d.clientDomain)}</strong>.` : "This app registered itself; its name is not verified."}
Access goes to <strong>${escapeHtml(d.redirectHost)}</strong>. It can read steps, heart rate, sleep, workouts and weight, and cannot change anything.</p>
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
<button name="decision" value="approve">Continue with GitHub</button> <button name="decision" value="deny">Cancel</button></form></html>`;
}

export async function githubLogin(code: string, verifier: string, redirectUri: string, env: Env): Promise<{ id: number; login: string }> {
  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID!, client_secret: env.GITHUB_CLIENT_SECRET!, code, code_verifier: verifier, redirect_uri: redirectUri,
    }),
  });
  const token = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!token.access_token) throw new Error(`GitHub token exchange failed: ${token.error ?? tokenRes.status}`);
  const userRes = await fetch("https://api.github.com/user", {
    headers: { authorization: `Bearer ${token.access_token}`, accept: "application/vnd.github+json", "user-agent": "health-pipeline" },
  });
  if (!userRes.ok) throw new Error(`GitHub user lookup failed: ${userRes.status}`);
  return (await userRes.json()) as { id: number; login: string };
}

async function showConsent(req: Request, oauth: OAuthHelpers): Promise<Response> {
  const request = await oauth.parseAuthRequest(req);
  if (!REDIRECT_URIS.has(request.redirectUri)) return text("This server only accepts Claude as a client.", 403);
  const details = await oauth.describeConsent(request);
  const consent = await oauth.beginConsent(request);
  consent.headers.set("content-type", "text/html; charset=utf-8");
  return new Response(consentPage(details, consent.handle), { headers: consent.headers });
}

async function submitConsent(req: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  const form = await req.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(req, handle, { scope: [SCOPE] });
  const verifier = randomToken();
  const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
  const github = new URL("https://github.com/login/oauth/authorize");
  github.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID!, redirect_uri: new URL("/callback", req.url).href, state,
    code_challenge: await s256(verifier), code_challenge_method: "S256", allow_signup: "false",
  }).toString();
  return redirect(github.href, headers);
}

async function finishLogin(req: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  const { request, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
  const params = new URL(req.url).searchParams;
  const deny = (r: AuthRequest) => redirect(authorizationErrorRedirect(r, "access_denied"), headers);
  const code = params.get("code");
  if (params.get("error") || !code) return deny(request);
  const user = await githubLogin(code, data.verifier, new URL("/callback", req.url).href, env);
  if (user.login.toLowerCase() !== env.ALLOWED_GITHUB_LOGIN!.toLowerCase()) return deny(request);
  const { redirectTo } = await oauth.completeAuthorization({
    request, userId: String(user.id), metadata: {}, scope: [SCOPE], props: { login: user.login },
  });
  return redirect(redirectTo, headers);
}

const loginHandler = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const oauth = (env as AuthEnv).OAUTH_PROVIDER;
    const { pathname } = new URL(req.url);
    try {
      if (pathname === "/authorize" && req.method === "GET") return await showConsent(req, oauth);
      if (pathname === "/authorize" && req.method === "POST") return await submitConsent(req, env, oauth);
      if (pathname === "/callback" && req.method === "GET") return await finishLogin(req, env, oauth);
      return text("not found", 404);
    } catch (e) {
      if (e instanceof AuthorizationError) return e.redirectTo ? Response.redirect(e.redirectTo, 302) : text(e.description, 400);
      if (e instanceof CimdFetchError) return text("This app could not be verified.", 400);
      throw e;
    }
  },
};

const providers = new Map<string, OAuthProvider<Env>>();

/** Built per origin, because the OAuth metadata has to name the URL the Worker is served from. */
function provider(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: {
        async fetch(req: Request, env: Env, ctx: ExecutionContext) {
          // Checked again here so changing the allowed login cuts off tokens already issued.
          const login = (ctx.props as { login?: string } | undefined)?.login;
          if (!login || login.toLowerCase() !== env.ALLOWED_GITHUB_LOGIN?.toLowerCase()) return text("forbidden", 403);
          return handleMcp(req, env);
        },
      },
      defaultHandler: loginHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientRegistrationCallback: ({ clientMetadata }) => {
        const uris = clientMetadata.redirect_uris;
        if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => REDIRECT_URIS.has(String(u)))) {
          return { code: "invalid_redirect_uri", description: "This server only accepts Claude as a client." };
        }
      },
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE],
      requiredScopes: [SCOPE],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "Health pipeline" },
    });
    providers.set(origin, p);
  }
  return p;
}

export const handleAuth = (req: Request, env: Env, ctx: ExecutionContext) => provider(new URL(req.url).origin).fetch(req, env, ctx);
