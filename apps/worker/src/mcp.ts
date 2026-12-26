import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Env } from "./env";
import { readOnlySql, SqlRejected } from "./readonly-sql";

type Param = string | number | null;
interface Table { columns: string[]; rows: Record<string, unknown>[] }

async function run(db: D1Database, sql: string, params: Param[] = []): Promise<Table> {
  const [columns, ...values] = await db.prepare(sql).bind(...params).raw({ columnNames: true });
  const names = (columns ?? []) as string[];
  return { columns: names, rows: values.map((v) => Object.fromEntries(names.map((n, i) => [n, (v as unknown[])[i]]))) };
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const readOnly = { readOnlyHint: true, openWorldHint: false };

async function reply(work: () => Promise<Table>) {
  try {
    const t = await work();
    return { content: [{ type: "text" as const, text: JSON.stringify(t) }], structuredContent: { ...t } };
  } catch (e) {
    if (!(e instanceof SqlRejected)) console.error(e);
    return { isError: true, content: [{ type: "text" as const, text: `Query failed: ${(e as Error).message}` }] };
  }
}

export function buildMcpServer(db: D1Database): McpServer {
  const server = new McpServer({ name: "health-pipeline", version: "1.0.0" }, {
    instructions: "Read-only personal fitness data from a Huawei Band 10. Timestamps are local time (Asia/Jakarta), 'YYYY-MM-DD HH:MM:SS'. SQLite date('now') is UTC: use date('now','+7 hours') for today. Start with daily_summary; call get_schema before writing SQL.",
  });
  const output = { columns: z.array(z.string()), rows: z.array(z.record(z.unknown())) };

  server.registerTool("get_schema", {
    title: "Get schema", description: "Tables and views with their columns.", inputSchema: {}, outputSchema: output, annotations: readOnly,
  }, () => reply(() => run(db,
    `SELECT m.type AS kind, m.name AS name, group_concat(p.name || ' ' || p.type, ', ') AS columns
     FROM sqlite_master m JOIN pragma_table_info(m.name) p
     WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite_%' AND m.name NOT LIKE '_cf_%' AND m.name NOT IN ('d1_migrations','kv','drive_files')
     GROUP BY m.type, m.name ORDER BY m.type, m.name`)));

  server.registerTool("query", {
    title: "Run a read-only query",
    description: "One SQLite SELECT (or WITH … SELECT). Use ? placeholders with params. At most 5000 rows are returned.",
    inputSchema: { sql: z.string().max(20_000), params: z.array(z.union([z.string(), z.number(), z.null()])).max(50).optional() },
    outputSchema: output, annotations: readOnly,
  }, ({ sql, params }) => reply(async () => run(db, readOnlySql(sql), params)));

  server.registerTool("daily_summary", {
    title: "Daily summary",
    description: "One row per day: steps, heart rate, resting heart rate, sleep, workouts, weight. Dates are inclusive.",
    inputSchema: { from: day, to: day }, outputSchema: output, annotations: readOnly,
  }, ({ from, to }) => reply(() => run(db, "SELECT * FROM daily_summary WHERE day BETWEEN ? AND ? ORDER BY day", [from, to])));

  server.registerTool("list_activities", {
    title: "List workouts", description: "Workouts between two dates (inclusive), newest first.",
    inputSchema: { from: day, to: day, type: z.string().max(50).optional() }, outputSchema: output, annotations: readOnly,
  }, ({ from, to, type }) => reply(() => run(db,
    "SELECT * FROM activities WHERE date(start_ts) BETWEEN ? AND ? AND (? IS NULL OR type = upper(?)) ORDER BY start_ts DESC",
    [from, to, type ?? null, type ?? null])));

  server.registerTool("heart_rate_during", {
    title: "Heart rate during a workout", description: "Per-minute heart rate during one workout. Get the id from list_activities.",
    inputSchema: { activity_id: z.string().max(100) }, outputSchema: output, annotations: readOnly,
  }, ({ activity_id }) => reply(() => run(db,
    `SELECT h.ts, h.bpm FROM activities a JOIN heart_rate h
       ON h.ts BETWEEN strftime('%Y-%m-%d %H:%M:00', a.start_ts) AND datetime(a.start_ts, '+' || COALESCE(a.elapsed_s, a.active_s, 0) || ' seconds')
     WHERE a.id = ? ORDER BY h.ts`, [activity_id])));

  return server;
}

/** Stateless: each request gets its own server, so no Durable Object is needed. */
export async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = buildMcpServer(env.DB);
  await server.connect(transport);
  return transport.handleRequest(req);
}
