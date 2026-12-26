import { readIngestRequest, BadRequest } from "./ingest";
import { logIngest, upsertBatch } from "./db";
import { syncDrive } from "./drive";
import { exportSummary } from "./export";
import { handleAuth, isAuthPath, mcpConfigured } from "./auth";
import { handleWeb, isWebPath, webConfigured } from "./web";
import type { Env } from "./env";

export type { Env };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function authorized(req: Request, env: Env): boolean {
  if (!env.INGEST_TOKEN) return false;
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") && timingSafeEqual(h.slice(7), env.INGEST_TOKEN);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function dateRange(url: URL): [string, string] {
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10); // WIB
  const from = url.searchParams.get("from") ?? new Date(Date.now() - 30 * 86400 * 1000).toISOString().slice(0, 10);
  const to = url.searchParams.get("to") ?? today;
  if (!DATE.test(from) || !DATE.test(to)) throw new BadRequest("from/to must be YYYY-MM-DD");
  return [from, to];
}

const driveConfigured = (env: Env) => Boolean(env.GOOGLE_SERVICE_ACCOUNT && env.DRIVE_FOLDER_IDS);

const syncAndExport = async (env: Env) => ({ ...(await syncDrive(env)), summary: await exportSummary(env) });

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/health") return json({ ok: true });
      if (isAuthPath(url.pathname) && mcpConfigured(env)) return await handleAuth(req, env, ctx);
      if (isWebPath(url.pathname) && webConfigured(env)) return await handleWeb(req, env);
      if (!authorized(req, env)) return json({ ok: false, error: "unauthorized" }, 401);

      if (req.method === "POST" && url.pathname === "/ingest") {
        const r = await readIngestRequest(req);
        const result = await upsertBatch(env.DB, r.batch, r.source);
        const upserted = Object.values(result.upserted).reduce((a, b) => a + b, 0);
        await logIngest(env.DB, r.source, r.fileName, result.rows_in, upserted, r.warnings.length);
        return json({ ok: true, ...result, warnings: r.warnings.slice(0, 50) });
      }

      if (req.method === "GET" && url.pathname === "/api/daily") {
        const [from, to] = dateRange(url);
        const { results } = await env.DB.prepare("SELECT * FROM daily_summary WHERE day BETWEEN ? AND ? ORDER BY day").bind(from, to).all();
        return json({ ok: true, from, to, rows: results });
      }

      if (req.method === "GET" && url.pathname === "/api/activities") {
        const [from, to] = dateRange(url);
        const { results } = await env.DB
          .prepare("SELECT * FROM activities WHERE date(start_ts) BETWEEN ? AND ? ORDER BY start_ts DESC").bind(from, to).all();
        return json({ ok: true, from, to, rows: results });
      }

      if (req.method === "GET" && url.pathname === "/api/ingest-log") {
        const { results } = await env.DB.prepare("SELECT * FROM ingest_log ORDER BY id DESC LIMIT 50").all();
        return json({ ok: true, rows: results });
      }

      if (req.method === "POST" && url.pathname === "/admin/sync-drive") {
        if (!driveConfigured(env)) return json({ ok: false, error: "Drive sync is not configured" }, 400);
        return json({ ok: true, ...(await syncAndExport(env)) });
      }

      return json({ ok: false, error: "not found" }, 404);
    } catch (e) {
      if (e instanceof BadRequest) return json({ ok: false, error: e.message }, 400);
      console.error(e);
      return json({ ok: false, error: "internal error" }, 500);
    }
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!driveConfigured(env)) {
      console.log("Drive sync skipped: GOOGLE_SERVICE_ACCOUNT / DRIVE_FOLDER_IDS not set");
      return;
    }
    ctx.waitUntil(syncAndExport(env).then((r) => console.log("drive sync", JSON.stringify(r))));
  },
} satisfies ExportedHandler<Env>;
