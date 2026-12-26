/**
 * Gets a Google OAuth refresh token for the Drive cron (Fase 3).
 *
 * 1. Google Cloud Console → enable "Google Drive API" → OAuth consent screen
 *    (External, add yourself as test user, then "Publish app" so the refresh
 *    token does not expire after 7 days) → Credentials → OAuth client ID →
 *    "Desktop app".
 * 2. GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... pnpm google-auth
 * 3. Open the printed URL, approve, then store the printed refresh token:
 *      npx wrangler secret put GOOGLE_CLIENT_ID
 *      npx wrangler secret put GOOGLE_CLIENT_SECRET
 *      npx wrangler secret put GOOGLE_REFRESH_TOKEN
 */
import { createServer } from "node:http";

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first.");
  process.exit(1);
}

const PORT = 53682;
const redirectUri = `http://127.0.0.1:${PORT}/callback`;
const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
auth.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: "code",
  scope: "https://www.googleapis.com/auth/drive.readonly",
  access_type: "offline",
  prompt: "consent",
}).toString();

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", redirectUri);
  if (url.pathname !== "/callback") { res.writeHead(404).end(); return; }
  const code = url.searchParams.get("code");
  if (!code) { res.writeHead(400).end(`Error: ${url.searchParams.get("error")}`); return; }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
  });
  const body = (await tokenRes.json()) as { refresh_token?: string; error?: string };
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(body.refresh_token ? "Done. Return to the terminal." : `Failed: ${JSON.stringify(body)}`);
  if (body.refresh_token) {
    console.log("\nGOOGLE_REFRESH_TOKEN =", body.refresh_token);
    console.log("Store it with: npx wrangler secret put GOOGLE_REFRESH_TOKEN  (run in apps/worker)");
  } else console.error("No refresh token returned:", body);
  server.close();
});

server.listen(PORT, "127.0.0.1", () => console.log(`Open this URL in your browser:\n\n${auth}\n`));
