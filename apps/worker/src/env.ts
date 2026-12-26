export interface Env {
  DB: D1Database;
  /** Bearer token for /ingest, /api/* and /admin/*. Set with `wrangler secret put INGEST_TOKEN`. */
  INGEST_TOKEN: string;
  /** Fase 3 (optional): Google OAuth for the Drive cron. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  /** Comma-separated Drive folder IDs that Health Sync writes to. */
  DRIVE_FOLDER_IDS?: string;
  /** Files processed per cron run (default 15). Keep low on the Workers Free plan. */
  DRIVE_MAX_FILES_PER_RUN?: string;
  /** MCP server for Claude. Without all four, /mcp and the login pages answer 404. */
  OAUTH_KV?: KVNamespace;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** The one GitHub username that may sign in. */
  ALLOWED_GITHUB_LOGIN?: string;
}
