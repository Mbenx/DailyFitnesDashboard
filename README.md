# Daily Fitness Dashboard — Huawei Health pipeline

Huawei Health keeps its data to itself: no Google Fit sync, and the official Health Kit needs an app published on AppGallery. This project gets the data out anyway and into a SQL database that dashboards, a mobile app and Claude (via MCP) can query.

```
Huawei Band 10 → Huawei Health → Health Sync ─┬→ Google Drive (CSV) ──→ Worker cron, every 2 h ─┐
Fitdays scale  → Health Connect ──────────────┤                                               │
                                              └→ Health Connect → Flutter app (planned) ──────┤
                                                                                              ▼
                                                           Cloudflare Worker  ──  D1 (SQLite)
                                                                    │
                                                                    ├── /mcp (GitHub login) → Claude dashboard
                                                                    └── /    (GitHub login) → dashboard website
```

| Part | Status |
|---|---|
| `packages/healthsync-parser`: parses Health Sync's CSVs (steps, heart rate, sleep stages, SpO2, workouts, body composition) | ✅ |
| `apps/worker`: Cloudflare Worker + D1, idempotent `/ingest`, sleep-session builder, read API | ✅ |
| Drive cron every 2 hours (`scheduled()`) | ✅ code + tests, needs a Google service account key |
| `scripts/backfill`: load historical CSVs | ✅ |
| MCP server for Claude at `/mcp`, read-only, GitHub login (Fase 2) | ✅ code + tests, needs a GitHub OAuth app |
| Dashboard website at `/`, GitHub login | ✅ uses the same GitHub OAuth app as the MCP server |
| Flutter app reading Health Connect (Fase 4) | ⏳ see `PLAN.md` |

## Design notes

- **Idempotent ingest.** Health Sync writes the same data as daily, weekly *and* monthly files, and rewrites today's file all day. Every table has a natural primary key (minute timestamp, sleep-segment start, `TYPE_start`), and every write is an `INSERT … ON CONFLICT DO UPDATE`. Re-sending anything is safe.
- **Change detection by `modifiedTime`, not file name.** Health Sync replaces files (new Drive IDs) when it rewrites them. The cron lists the Health Sync folders for files modified since its cursor, processes only daily and workout files, and remembers `(file_id, modifiedTime)` so unchanged files are never downloaded twice.
- **Local time.** Health Sync writes local time without an offset. Everything is stored as `YYYY-MM-DD HH:MM:SS` WIB (UTC+7, no DST), so `date(ts)` in SQL gives the local day.
- **Sleep sessions** are rebuilt from stage segments: a gap > 60 min starts a new session, `sleep_date` is the wake-up day, and a session under 3 h starting 09:00–18:00 is a nap.
- **Read-only MCP.** D1 has no read-only user, so the `query` tool accepts one `SELECT`/`WITH` statement, checks it outside quotes and comments, and runs it as a subquery with a row cap. Only Claude's OAuth callback can receive tokens, and only one GitHub account can sign in.
- **D1 limits.** Unchanged rows are skipped on upsert and the per-minute tables are `WITHOUT ROWID`, to stay inside the Free plan's daily write quota. At most 100 bound parameters per statement, so rows are packed into multi-row `VALUES` up to that limit and sent in `db.batch()` transactions.

## Setup

Requires Node 20+, pnpm and a Cloudflare account.

```bash
pnpm install
pnpm test                       # parser + Worker tests (Workers runtime via Miniflare)

cd apps/worker
npx wrangler login
npx wrangler d1 create health-db          # paste database_id into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV # paste id into wrangler.jsonc
npx wrangler secret put INGEST_TOKEN      # long random string
pnpm db:migrate:remote
pnpm deploy
```

### Backfill history

Download the "Health Sync …" folders from Google Drive (ZIP), extract into `./data/healthsync/` (git-ignored), then:

```bash
pnpm backfill --dir ../data/healthsync --dry-run
pnpm backfill --dir ../data/healthsync --url https://health-pipeline.<you>.workers.dev --token $INGEST_TOKEN
```

### Drive cron (every 2 hours)

The Worker reads Drive as a Google service account, so there is no consent screen and no token that expires, and it only sees the folders you share.

1. In Google Cloud, enable the Google Drive API, create a service account and download a JSON key.
2. Share each "Health Sync …" folder with the service account's email as Viewer.
3. `cd apps/worker && npx wrangler secret put GOOGLE_SERVICE_ACCOUNT < key.json`, then delete the file.

The folder IDs are in `wrangler.jsonc` (`DRIVE_FOLDER_IDS`). Add the "Berat badan" folder once Health Sync creates it. To drain a backlog without waiting for the cron: `curl -X POST -H "Authorization: Bearer $INGEST_TOKEN" https://…/admin/sync-drive`.

> On the Workers **Free** plan an invocation gets ~10 ms CPU, which is tight for parsing many CSVs at once. Keep `DRIVE_MAX_FILES_PER_RUN` low (default 15), or use Workers Paid.

### Summary file (optional)

For a dashboard that can read Drive but not the MCP server, the sync also writes the last 90 days to one CSV. Create an empty file in Drive, share it with the service account as Editor and put its ID in `SUMMARY_FILE_ID` in `wrangler.jsonc`.

### Claude connector (MCP)

Create a GitHub OAuth app (Settings → Developer settings → OAuth Apps) with the callback URL `https://health-pipeline.<you>.workers.dev/callback`, then:

```bash
cd apps/worker
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put ALLOWED_GITHUB_LOGIN   # the one GitHub username that may sign in
```

In claude.ai, add a custom connector with the URL `https://health-pipeline.<you>.workers.dev/mcp`. Tools: `daily_summary`, `list_activities`, `heart_rate_during`, `get_schema`, `query`. Until all three secrets are set, the endpoint is off.

### Dashboard website

Open `https://health-pipeline.<you>.workers.dev/` and sign in with the GitHub account in `ALLOWED_GITHUB_LOGIN`; everyone else is refused. It needs the same three secrets as the connector and nothing more: its login returns to `/callback/web`, which GitHub accepts because it is below the registered `/callback`. Sessions last 30 days and are stored in KV as hashes.

## API

All endpoints except `/health`, the website and the MCP login need `Authorization: Bearer <INGEST_TOKEN>`.

| Method | Path | |
|---|---|---|
| `GET` | `/health` | liveness |
| `POST` | `/ingest` | JSON batch (`steps`, `heart_rate`, `spo2`, `sleep`, `activities`, `body`), or a raw Health Sync CSV with `Content-Type: text/csv` and `X-File-Name` |
| `GET` | `/api/daily?from=&to=` | rows of the `daily_summary` view |
| `GET` | `/api/activities?from=&to=` | workouts |
| `GET` | `/api/ingest-log` | last 50 ingests |
| `POST` | `/admin/sync-drive` | run the Drive sync now |

Useful SQL (`npx wrangler d1 execute health-db --remote --command "…"`):

```sql
SELECT * FROM daily_summary ORDER BY day DESC LIMIT 14;
SELECT * FROM sleep_sessions WHERE is_nap = 0 ORDER BY start_ts DESC LIMIT 7;
SELECT * FROM activities ORDER BY start_ts DESC;
```

## Privacy

No real health data is committed: test fixtures use made-up values and `data/` is git-ignored. Tokens live in Wrangler secrets / `.dev.vars` (git-ignored).
