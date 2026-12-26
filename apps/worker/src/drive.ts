import { granularity, isIgnoredFile, mergeBatches, parseFile, batchSize } from "@dfd/healthsync-parser";
import { kvGet, kvSet, logIngest, upsertBatch } from "./db";
import type { Env } from "./env";

export interface DriveFile { id: string; name: string; modifiedTime: string }

const CURSOR_KEY = "drive_cursor";
/** Re-read a little before the cursor: Drive's modifiedTime and listing are not strictly ordered. */
const CURSOR_OVERLAP_MS = 10 * 60 * 1000;
/** First run without a cursor looks this far back. Older data comes from the backfill script. */
const FIRST_RUN_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;

export async function getAccessToken(env: Env, fetcher: typeof fetch = fetch): Promise<string> {
  const res = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID ?? "",
      client_secret: env.GOOGLE_CLIENT_SECRET ?? "",
      refresh_token: env.GOOGLE_REFRESH_TOKEN ?? "",
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Google token refresh failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

export function buildListQuery(folderIds: string[], modifiedAfterIso: string): string {
  const parents = folderIds.map((id) => `'${id.replace(/'/g, "")}' in parents`).join(" or ");
  return `(${parents}) and trashed = false and mimeType != 'application/vnd.google-apps.folder' and modifiedTime > '${modifiedAfterIso}'`;
}

export async function listChangedFiles(token: string, folderIds: string[], modifiedAfterIso: string, fetcher: typeof fetch = fetch): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const url = new URL("https://www.googleapis.com/drive/v3/files");
    url.searchParams.set("q", buildListQuery(folderIds, modifiedAfterIso));
    url.searchParams.set("fields", "nextPageToken,files(id,name,modifiedTime)");
    url.searchParams.set("orderBy", "modifiedTime");
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetcher(url, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Drive list failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { files: DriveFile[]; nextPageToken?: string };
    files.push(...body.files);
    pageToken = body.nextPageToken;
  } while (pageToken);
  return files;
}

/**
 * Health Sync writes the same data as daily, weekly and monthly files. The
 * cron only needs the daily ones (rewritten through the day) and activity
 * summaries; weekly/monthly copies are left to the one-off backfill.
 */
export function selectFiles(files: DriveFile[]): DriveFile[] {
  return files
    .filter((f) => !isIgnoredFile(f.name))
    .filter((f) => ["daily", "activity"].includes(granularity(f.name)))
    .sort((a, b) => a.modifiedTime.localeCompare(b.modifiedTime));
}

export interface SyncResult { listed: number; selected: number; processed: string[]; skipped_unchanged: number; rows: number; remaining: number; warnings: number }

export async function syncDrive(env: Env, fetcher: typeof fetch = fetch, now = new Date()): Promise<SyncResult> {
  const folderIds = (env.DRIVE_FOLDER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (folderIds.length === 0) throw new Error("DRIVE_FOLDER_IDS is not set");
  const maxFiles = Number(env.DRIVE_MAX_FILES_PER_RUN ?? "15");

  const cursor = (await kvGet(env.DB, CURSOR_KEY)) ?? new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS).toISOString();
  const after = new Date(Date.parse(cursor) - CURSOR_OVERLAP_MS).toISOString();

  const token = await getAccessToken(env, fetcher);
  const listed = await listChangedFiles(token, folderIds, after, fetcher);
  const candidates = selectFiles(listed);

  // Skip files whose current version was already processed.
  const known = new Map<string, string>();
  if (candidates.length > 0) {
    const ids = candidates.map((f) => f.id);
    for (let i = 0; i < ids.length; i += 90) {
      const slice = ids.slice(i, i + 90);
      const { results } = await env.DB
        .prepare(`SELECT file_id, modified_at FROM drive_files WHERE file_id IN (${slice.map(() => "?").join(",")})`)
        .bind(...slice).all<{ file_id: string; modified_at: string }>();
      for (const r of results) known.set(r.file_id, r.modified_at);
    }
  }
  const todo = candidates.filter((f) => known.get(f.id) !== f.modifiedTime);
  const batchFiles = todo.slice(0, maxFiles);

  const batches = [];
  let warnings = 0;
  for (const f of batchFiles) {
    const res = await fetcher(`https://www.googleapis.com/drive/v3/files/${f.id}?alt=media`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Drive download failed for ${f.name}: ${res.status}`);
    const parsed = parseFile(f.name, await res.text());
    warnings += parsed.warnings.length;
    batches.push(parsed.batch);
  }

  const merged = mergeBatches(...batches);
  let rows = 0;
  if (batchFiles.length > 0) {
    const r = await upsertBatch(env.DB, merged, "healthsync_drive");
    rows = r.rows_in;
    const nowIso = now.toISOString();
    await env.DB.batch(batchFiles.map((f) =>
      env.DB.prepare(`INSERT INTO drive_files (file_id, name, modified_at, processed_at) VALUES (?,?,?,?)
                      ON CONFLICT(file_id) DO UPDATE SET name=excluded.name, modified_at=excluded.modified_at, processed_at=excluded.processed_at`)
        .bind(f.id, f.name, f.modifiedTime, nowIso)));
    await logIngest(env.DB, "healthsync_drive", `cron: ${batchFiles.length} file(s)`, batchSize(merged), rows, warnings);
  }

  const remaining = todo.length - batchFiles.length;
  // Advance the cursor only past what was fully handled.
  const newCursor = remaining > 0
    ? batchFiles[batchFiles.length - 1]!.modifiedTime
    : listed.reduce((m, f) => (f.modifiedTime > m ? f.modifiedTime : m), cursor);
  await kvSet(env.DB, CURSOR_KEY, newCursor);

  return {
    listed: listed.length, selected: candidates.length, processed: batchFiles.map((f) => f.name),
    skipped_unchanged: candidates.length - todo.length, rows, remaining, warnings,
  };
}
