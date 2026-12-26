# Huawei Health Pipeline — Implementation Plan

> **Status (23 Des 2026):** Fase 1 (parser, Worker + D1, `/ingest`, backfill) dan Fase 3 (cron Drive tiap 2 jam) **sudah diimplementasi dan dites** — lihat `README.md`. Yang belum: deploy ke akunmu, backfill data asli, Google OAuth untuk cron, Fase 2 (MCP) dan Fase 4 (Flutter).
>
> Temuan saat implementasi:
> - Health Sync **mengganti file** (ID Drive baru) saat menulis ulang, jadi jangan simpan ID file sebagai referensi tetap. Cron memakai `modifiedTime` + `(file_id, modifiedTime)`.
> - Header SpO2: `Tanggal,Waktu,Saturasi oksigen`.
> - Tabel tambahan `body_composition` untuk timbangan Fitdays (Health Connect → Health Sync "Berat badan"). Format CSV-nya belum terlihat; parser membaca kolom berdasarkan kata kunci (Berat, Lemak, BMI, Otot, Tulang, Air) — cek saat file pertama muncul.

> Rencana ini ditulis untuk dieksekusi bertahap dengan Claude Code.
> Kerjakan **satu fase per sesi**, dan berhenti di setiap **✅ Checkpoint** untuk verifikasi manual sebelum lanjut.

## 0. Tujuan

Mengumpulkan data Huawei Band 10 (langkah, detak jantung, tidur, SpO2, aktivitas olahraga) ke **Cloudflare D1**. Data itu lalu bisa dibaca oleh:

1. **Daily Fitness Dashboard** di Claude, lewat konektor MCP kustom (query SQL live).
2. **App Flutter** (nanti), yang juga menjadi sumber data utama.

Proyek ini sekaligus menjadi **portofolio**: mobile + backend serverless + SQL + integrasi AI (MCP).

### Arsitektur target

```
Band 10 → Huawei Health → Health Sync ─┬→ Google Drive (CSV) ──→ [Fase 1 backfill / Fase 2 cron] ─┐
                                       └→ Health Connect ──→ App Flutter [Fase 3] ──→ POST /ingest ─┤
                                                                                                    ▼
                                                                         Cloudflare Worker ── D1 (SQLite)
                                                                                │
                                                                                └── /mcp (OAuth) ──→ Claude (dashboard + chat)
```

### Fase

| Fase | Isi | Hasil |
|---|---|---|
| 1 | Worker + D1 + endpoint `/ingest` + backfill CSV dari Drive | Data Sep–Des 2026 masuk D1 |
| 2 | Server MCP di Worker (OAuth) + konek ke claude.ai | Dashboard bisa query D1 |
| 3 | Cron di Worker yang menarik CSV baru dari Drive **setiap 2 jam** | Data selalu update tanpa app |
| 4 | App Flutter: Health Connect → `/ingest` di background | Sumber data utama, portofolio mobile |

Fase 3 **disarankan dikerjakan langsung setelah Fase 1**, sebelum Fase 2, supaya data mengalir otomatis tiap 2 jam sejak awal. Kalau Fase 4 sudah jalan, Fase 3 boleh dimatikan.

---

## 1. Fakta data yang sudah diverifikasi

Diambil dari file asli di Google Drive pada 22 Des 2026.

### Folder Drive

| Folder | ID |
|---|---|
| Health Sync (root, baru) | `1lhfzvnzGH9OEyPfvectKdGq4la_Dn70C` |
| Health Sync Langkah | `18MGeVxGYOtcT3oU34YdpITOrgunJxnid` |
| Health Sync Detak jantung | `1yl3VqvwLqrZ8gmQxMgTgRJ3Ymk5iolhU` |
| Health Sync Tidur | `1CFLhenUQvZj123nVKXYq_b2U18nUErFx` |
| Health Sync Aktivitas | `1JeiK1SSqxbdMMa7obWebgGM1dRyeeCRz` |
| Health Sync Saturasi oksigen | `1gR_4I_NNmOshhoRNRxIDBR93MivHhl2l` |

Folder Langkah dan Tidur berada di root My Drive, bukan di dalam folder `Health Sync`. Jangan mengandalkan struktur folder; cari berdasarkan ID atau nama.

### Pola nama file

Satu jenis data muncul dalam **tiga granularitas yang tumpang tindih**:

- Harian: `Langkah 2026.01.21 Huawei Health.csv`
- Mingguan (ISO week): `Langkah 03-2026 Huawei Health.csv`
- Bulanan (nama bulan Indonesia): `Langkah November 2026 Huawei Health.csv`

Aktivitas: satu sesi menghasilkan tiga file:
- `TENNIS 2026.01.21 10.00.csv` (ringkasan, 1 baris)
- `2026.01.21 10.00-TENNIS.fit` dan `.tcx` (detail; abaikan dulu)

➡️ **Ingest harus idempoten (upsert).** File yang tumpang tindih tidak boleh membuat data dobel.

### Format CSV (header persis, angka hanya contoh)

Semua file: pemisah koma, encoding UTF-8, timestamp **waktu lokal Asia/Jakarta tanpa offset**, format `YYYY.MM.DD HH:MM:SS`. Kolom `Waktu` redundan dengan `Tanggal`.

**Langkah** (per menit, hanya menit yang ada langkahnya):
```
Tanggal,Waktu,Langkah
2026.01.15 08:00:00,08:00:00,10
```

**Detak jantung** (per menit; `Sumber` biasanya kosong):
```
Tanggal,Waktu,Detak jantung,Sumber
2026.01.21 09:00:00,09:00:00,70,
```

**Tidur** (per segmen fase; `Tahap tidur` ∈ `light|deep|rem|awake`):
```
Tanggal,Waktu,Durasi dalam detik,Tahap tidur
2026.01.16 22:00:00,22:00:00,300,awake
2026.01.16 22:05:00,22:05:00,1500,light
```
Tidur siang juga muncul (contoh: `2026.01.16 13:00:00, 3600, light`).

**Aktivitas** (ringkasan sesi, nilai kosong ditulis `null` atau kosong):
```
Aplikasi sumber,Jenis aktivitas,Nama aktivitas,Tanggal,Waktu,Waktu berlalu,Waktu aktif,Jarak (km),Kalori (kkal),Langkah,Detak jantung rata-rata,Detak jantung maksimum,Kecepatan rata-rata,Kecepatan maksimum,Gaya utama,Jumlah kayuhan,Jumlah putaran
null,TENNIS,null,2026.01.21 10:00:00,10:00:00,3600,3000,0.0,300.0,0,140,160,0.0,0.0,,0,0
```
`Waktu berlalu` dan `Waktu aktif` dalam detik.

**Saturasi oksigen**: file yang ada baru berisi header (65 byte). Parser harus membaca header secara dinamis dan menerima file kosong.

### Cakupan data saat ini

- Langkah dan detak jantung: file bulanan September, Oktober, November 2026, plus file mingguan dan harian Desember.
- Tidur: baru minggu 51 (mulai ~16 Des). Data tidur sebelumnya belum diekspor ke Drive.
- Aktivitas: baru 1 sesi.

---

## 2. Struktur repo

Monorepo, satu repo GitHub publik (untuk portofolio):

```
huawei-health-pipeline/
├── README.md                 # cerita proyek + diagram arsitektur + screenshot
├── apps/
│   ├── worker/               # Cloudflare Worker (TypeScript)
│   │   ├── src/
│   │   │   ├── index.ts      # router: /ingest, /api/*, /mcp, scheduled()
│   │   │   ├── ingest.ts     # validasi + upsert batch
│   │   │   ├── parsers/      # parser CSV Health Sync (dipakai bersama)
│   │   │   ├── mcp.ts        # server MCP + tools
│   │   │   ├── drive.ts      # (Fase 3) klien Google Drive
│   │   │   └── sleep.ts      # pengelompokan segmen → sesi tidur
│   │   ├── migrations/       # SQL D1 berurutan
│   │   ├── test/             # vitest + fixtures CSV
│   │   └── wrangler.jsonc
│   └── mobile/               # (Fase 4) Flutter
├── packages/
│   └── healthsync-parser/    # parser CSV, dipakai worker dan script backfill
└── scripts/
    └── backfill/             # baca folder CSV lokal → POST /ingest
```

Tooling: `pnpm` workspaces, TypeScript strict, `vitest`, `wrangler`.

---

## 3. Fase 1 — Worker + D1 + backfill

### 3.1 Setup

```bash
pnpm create cloudflare@latest apps/worker   # pilih "Hello World Worker", TypeScript
cd apps/worker
npx wrangler d1 create health-db           # salin database_id ke wrangler.jsonc
npx wrangler secret put INGEST_TOKEN       # token acak panjang, simpan di password manager
```

`wrangler.jsonc` minimal:
```jsonc
{
  "name": "health-pipeline",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "d1_databases": [{ "binding": "DB", "database_name": "health-db", "database_id": "<id>" }]
}
```

### 3.2 Skema D1 (`migrations/0001_init.sql`)

Konvensi waktu: simpan sebagai teks `YYYY-MM-DD HH:MM:SS` **waktu lokal Asia/Jakarta** (UTC+7, tanpa DST). Format ini bisa diurutkan sebagai string dan langsung dipakai `date()` di SQLite. Klien yang punya UTC (Flutter) wajib mengonversi ke WIB sebelum mengirim.

```sql
CREATE TABLE steps (
  ts      TEXT PRIMARY KEY,          -- awal menit
  steps   INTEGER NOT NULL CHECK (steps >= 0),
  source  TEXT NOT NULL DEFAULT 'healthsync_drive'
);

CREATE TABLE heart_rate (
  ts      TEXT PRIMARY KEY,
  bpm     INTEGER NOT NULL CHECK (bpm BETWEEN 25 AND 250),
  source  TEXT NOT NULL DEFAULT 'healthsync_drive'
);

CREATE TABLE spo2 (
  ts      TEXT PRIMARY KEY,
  pct     REAL NOT NULL CHECK (pct BETWEEN 50 AND 100),
  source  TEXT NOT NULL DEFAULT 'healthsync_drive'
);

CREATE TABLE sleep_segments (
  start_ts   TEXT PRIMARY KEY,
  end_ts     TEXT NOT NULL,           -- dihitung: start + duration
  duration_s INTEGER NOT NULL,
  stage      TEXT NOT NULL CHECK (stage IN ('light','deep','rem','awake')),
  source     TEXT NOT NULL DEFAULT 'healthsync_drive'
);

-- Dihitung ulang setiap ada segmen tidur baru (lihat 3.4)
CREATE TABLE sleep_sessions (
  start_ts   TEXT PRIMARY KEY,
  end_ts     TEXT NOT NULL,
  sleep_date TEXT NOT NULL,           -- tanggal bangun (end_ts)
  is_nap     INTEGER NOT NULL,        -- 1 jika total < 3 jam dan mulai antara 09:00–18:00
  light_s INTEGER NOT NULL, deep_s INTEGER NOT NULL,
  rem_s   INTEGER NOT NULL, awake_s INTEGER NOT NULL,
  asleep_s INTEGER NOT NULL           -- light+deep+rem
);

CREATE TABLE activities (
  id            TEXT PRIMARY KEY,     -- `${type}_${start_ts}`
  type          TEXT NOT NULL,        -- TENNIS, STRENGTH_TRAINING, WALKING, ...
  name          TEXT,
  start_ts      TEXT NOT NULL,
  elapsed_s     INTEGER,
  active_s      INTEGER,
  distance_km   REAL,
  kcal          REAL,
  steps         INTEGER,
  hr_avg        INTEGER,
  hr_max        INTEGER,
  source_app    TEXT,
  source        TEXT NOT NULL DEFAULT 'healthsync_drive'
);
CREATE INDEX idx_activities_start ON activities(start_ts);

CREATE TABLE ingest_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  source     TEXT NOT NULL,
  file_name  TEXT,
  kind       TEXT NOT NULL,
  rows_in    INTEGER NOT NULL,
  rows_upserted INTEGER NOT NULL
);

-- (Fase 3) penanda file Drive yang sudah diproses
CREATE TABLE drive_files (
  file_id     TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  processed_at TEXT NOT NULL
);
```

`migrations/0002_views.sql`: view harian untuk dashboard.

```sql
CREATE VIEW daily_steps AS
SELECT date(ts) AS day, SUM(steps) AS steps
FROM steps GROUP BY day;

CREATE VIEW daily_heart_rate AS
SELECT date(ts) AS day,
       ROUND(AVG(bpm)) AS hr_avg, MIN(bpm) AS hr_min, MAX(bpm) AS hr_max,
       COUNT(*) AS samples
FROM heart_rate GROUP BY day;

-- Detak jantung istirahat: rata-rata 30 sampel terendah antara 00:00–07:00
CREATE VIEW daily_resting_hr AS
SELECT day, ROUND(AVG(bpm)) AS resting_hr FROM (
  SELECT date(ts) AS day, bpm,
         ROW_NUMBER() OVER (PARTITION BY date(ts) ORDER BY bpm) AS rn
  FROM heart_rate WHERE time(ts) < '07:00:00'
) WHERE rn <= 30 GROUP BY day;

CREATE VIEW daily_sleep AS
SELECT sleep_date AS day,
       SUM(CASE WHEN is_nap = 0 THEN asleep_s END) / 60 AS night_sleep_min,
       SUM(CASE WHEN is_nap = 1 THEN asleep_s END) / 60 AS nap_min,
       SUM(deep_s)/60 AS deep_min, SUM(rem_s)/60 AS rem_min,
       SUM(light_s)/60 AS light_min, SUM(awake_s)/60 AS awake_min
FROM sleep_sessions GROUP BY sleep_date;

CREATE VIEW daily_summary AS
SELECT d.day, s.steps, h.hr_avg, r.resting_hr, sl.night_sleep_min, sl.deep_min,
       (SELECT COUNT(*) FROM activities a WHERE date(a.start_ts) = d.day) AS activities,
       (SELECT SUM(kcal) FROM activities a WHERE date(a.start_ts) = d.day) AS activity_kcal
FROM (SELECT day FROM daily_steps UNION SELECT day FROM daily_heart_rate
      UNION SELECT day FROM daily_sleep) d
LEFT JOIN daily_steps s USING(day)
LEFT JOIN daily_heart_rate h USING(day)
LEFT JOIN daily_resting_hr r USING(day)
LEFT JOIN daily_sleep sl USING(day);
```

Terapkan: `npx wrangler d1 migrations apply health-db --local` lalu `--remote`.

### 3.3 Parser CSV (`packages/healthsync-parser`)

API:
```ts
type Kind = 'steps' | 'heart_rate' | 'sleep' | 'spo2' | 'activity';
detectKind(fileName: string, headerLine: string): Kind | null;
parseFile(fileName: string, text: string): { kind: Kind; rows: Row[]; warnings: string[] };
```

Aturan:
- Deteksi jenis **dari header**, bukan dari nama file (nama file dipakai sebagai cadangan). Header aktivitas diawali `Aplikasi sumber,Jenis aktivitas`.
- Ubah `2026.01.15 08:00:00` menjadi `2026-01-15 08:00:00`.
- `null`, string kosong, dan `NaN` → `null`. Angka `"300.0"` → `300`.
- Buang baris yang tidak valid (bpm di luar rentang, durasi negatif) lalu catat di `warnings`. Jangan lempar error untuk satu baris rusak.
- Abaikan file `.fit` dan `.tcx`.
- Dedup di dalam satu batch berdasarkan primary key (ambil yang terakhir).
- SpO2: ketahui kolom nilainya saat file berisi data muncul. Sementara itu, cari kolom yang namanya mengandung `Saturasi`/`SpO2`/`oksigen`. Kalau tidak ketemu, beri warning dan lewati.

Test (`vitest`), dengan fixture salinan potongan CSV di atas:
- Tiap jenis ter-parse dengan benar.
- File yang hanya berisi header → 0 baris, tanpa error.
- `null` di kolom aktivitas → `null`.
- File harian + mingguan dengan baris yang sama → setelah upsert, jumlah baris di D1 tidak berubah.

### 3.4 Endpoint `/ingest`

`POST /ingest`, header `Authorization: Bearer <INGEST_TOKEN>`, body JSON:
```json
{
  "source": "healthsync_drive",
  "file_name": "Langkah 03-2026 Huawei Health.csv",
  "steps":      [{ "ts": "2026-01-15 08:00:00", "steps": 10 }],
  "heart_rate": [{ "ts": "...", "bpm": 70 }],
  "spo2":       [{ "ts": "...", "pct": 97 }],
  "sleep":      [{ "start_ts": "...", "duration_s": 300, "stage": "awake" }],
  "activities": [{ "type": "TENNIS", "start_ts": "2026-01-21 10:00:00", "elapsed_s": 3600, "...": "..." }]
}
```

Implementasi:
- Validasi dengan `zod`. Body maksimal ~5 MB; klien wajib memecah batch (maks 5.000 baris per request).
- Upsert memakai `INSERT ... ON CONFLICT(pk) DO UPDATE SET ...` lewat `db.batch()` dalam potongan 100 statement. Perhatikan limit D1: jumlah parameter per statement dan jumlah statement per batch, jadi pakai multi-row `VALUES` sesuai batas parameter.
- Setelah ada segmen tidur baru: hitung ulang `sleep_sessions` untuk rentang tanggal yang terdampak (±1 hari).
  - Urutkan segmen; segmen baru memulai **sesi baru** jika jeda dari `end_ts` sebelumnya > 60 menit.
  - `sleep_date` = tanggal dari `end_ts` sesi.
  - `is_nap` = total < 3 jam **dan** mulai antara 09:00–18:00.
- Tulis satu baris ke `ingest_log` per request.
- Respons: `{ ok: true, upserted: { steps: n, ... }, warnings: [...] }`.

Endpoint baca kecil (untuk debugging dan app Flutter nanti), juga pakai bearer token:
- `GET /api/daily?from=YYYY-MM-DD&to=YYYY-MM-DD` → baris dari `daily_summary`
- `GET /api/activities?from=&to=`
- `GET /health` → `{ ok: true }` tanpa auth

### 3.5 Script backfill (`scripts/backfill`)

Cara paling sederhana tanpa OAuth Google:
1. Di Google Drive web, unduh folder `Health Sync`, `Health Sync Langkah`, dan `Health Sync Tidur` sebagai ZIP, lalu ekstrak ke `./data/healthsync/`.
2. Jalankan:
   ```bash
   pnpm backfill --dir ./data/healthsync --url https://health-pipeline.<subdomain>.workers.dev --token $INGEST_TOKEN
   ```
3. Script membaca semua `.csv` secara rekursif, mem-parse dengan `healthsync-parser`, lalu mengirim per file (dipecah per 5.000 baris).
4. Urutan: bulanan → mingguan → harian. Upsert membuat urutan tidak berpengaruh, tapi urutan ini memudahkan membaca log.
5. Tambahkan `--dry-run` yang hanya mencetak jumlah baris per jenis dan per file.

`data/` masuk `.gitignore`. **Jangan commit data kesehatan ke repo publik.**

### ✅ Checkpoint Fase 1

```bash
npx wrangler d1 execute health-db --remote --command \
  "SELECT * FROM daily_summary ORDER BY day DESC LIMIT 10"
```
Harus terlihat:
- Langkah dan detak jantung mulai September 2026.
- Tidur mulai ~16 Des.
- Aktivitas yang nilainya sama dengan di Huawei Health.

Jalankan backfill dua kali: jumlah baris tidak boleh bertambah.

---

## 4. Fase 2 — Server MCP + konektor Claude

### 4.1 Implementasi

Pakai dukungan MCP bawaan Cloudflare (paket `agents`, kelas `McpAgent`, transport streamable HTTP di `/mcp`) dan `@cloudflare/workers-oauth-provider` untuk OAuth.

Titik awal yang disarankan: template remote MCP server dengan GitHub OAuth dari Cloudflare (cek repo `cloudflare/ai`, folder `demos`, nama template terbaru). Gabungkan ke Worker yang sama supaya binding `DB` bisa dipakai bersama.

Auth:
- Login lewat GitHub OAuth App milikmu.
- **Allowlist satu username GitHub** (`ALLOWED_GITHUB_LOGIN` sebagai secret). Selain itu tolak.
- Jangan pernah membuat endpoint MCP tanpa auth: isinya data kesehatan.

### 4.2 Tools MCP

| Tool | Input | Keterangan |
|---|---|---|
| `get_schema` | — | Daftar tabel/view beserta kolomnya (dari `sqlite_master` + `pragma_table_info`) |
| `query` | `sql: string`, `params?: unknown[]` | **Hanya baca.** Lihat aturan di bawah |
| `daily_summary` | `from`, `to` | `SELECT * FROM daily_summary WHERE day BETWEEN ? AND ?` |
| `list_activities` | `from`, `to`, `type?` | |
| `heart_rate_during` | `activity_id` | Detak jantung per menit selama sesi aktivitas (join waktu) |

Aturan `query` hanya baca (D1 tidak punya user read-only, jadi dijaga di kode):
- Trim, buang komentar, tolak bila ada lebih dari satu statement (`;` di tengah).
- Harus diawali `SELECT` atau `WITH` (case-insensitive).
- Tolak kata kunci `INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|PRAGMA|VACUUM` di luar string literal.
- Tambahkan `LIMIT 5000` bila tidak ada `LIMIT`.
- Jalankan dengan `db.prepare(sql).bind(...params).all()`.
- Unit test untuk tiap kasus penolakan.

Hasil tool: JSON `{ columns: [...], rows: [{...}] }`. Dashboard di Claude membaca objek baris dengan format ini.

### 4.3 Hubungkan ke Claude

1. Deploy: `npx wrangler deploy`.
2. Di claude.ai → Settings → Connectors → **Add custom connector** → URL `https://health-pipeline.<subdomain>.workers.dev/mcp`.
3. Login GitHub saat diminta.
4. Kembali ke chat proyek **Daily Fitness Dashboard** dan minta Claude menambahkan sumber data dari konektor ini ke dashboard. Contoh query yang akan dipakai:
   - `SELECT * FROM daily_summary WHERE day >= date('now','-30 days') ORDER BY day`
   - `SELECT * FROM activities ORDER BY start_ts DESC LIMIT 50`

### ✅ Checkpoint Fase 2
- Di chat Claude: "berapa rata-rata langkah harian bulan November?" → Claude memanggil tool `query` dan menjawab dengan angka dari D1.
- Akses `/mcp` tanpa login → 401.

---

## 5. Fase 3 — Cron tarik CSV dari Drive (opsional)

Untuk menjaga data tetap update sebelum app Flutter jadi.

1. Buat project di Google Cloud Console, aktifkan Drive API, buat **OAuth client (Desktop app)**, scope `https://www.googleapis.com/auth/drive.readonly`.
2. Script satu kali (`scripts/google-auth`) untuk mendapatkan `refresh_token`, lalu simpan sebagai secret: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`.
   - Catatan: app OAuth yang masih berstatus "Testing" di Google membuat refresh token kedaluwarsa setelah 7 hari. Publish app ke "In production" (tanpa verifikasi, karena hanya kamu yang memakai), atau terima risiko re-auth.
3. `wrangler.jsonc`: `"triggers": { "crons": ["0 */2 * * *"] }` (**setiap 2 jam**). Cron Trigger gratis di paket Free, dan satu run hanya beberapa panggilan Drive API.
   - Health Sync menulis ulang file **hari ini** berkali-kali sepanjang hari. Karena itu deteksi file baru **berdasarkan `modifiedTime`**, bukan nama file. File harian hari ini akan diproses berkali-kali, dan itu aman karena upsert.
   - Simpan cursor `last_run_at` di D1 (tabel `drive_files` atau tabel `kv` kecil). Query Drive memakai `modifiedTime > cursor - 10 menit` supaya ada overlap.
4. `scheduled()`:
   - Tukar refresh token menjadi access token.
   - Untuk setiap folder ID di tabel §1: `files.list` dengan `q = '<folderId>' in parents and name contains 'Huawei Health' and modifiedTime > '<cursor>'`, ditambah file aktivitas `*.csv` di folder Aktivitas.
   - Proses **hanya file harian** (`YYYY.MM.DD`) dan file aktivitas. Lewati file mingguan dan bulanan karena isinya duplikat.
   - Lewati `file_id` yang sudah ada di `drive_files` dengan `modified_at` yang sama.
   - Parse → upsert (memakai fungsi yang sama dengan `/ingest`) → catat di `drive_files`.
   - Tarik ulang 3 hari terakhir setiap kali jalan, karena Health Sync bisa menulis ulang file hari sebelumnya.

### ✅ Checkpoint Fase 3
`npx wrangler dev --test-scheduled`, lalu `curl "http://localhost:8787/__scheduled?cron=0+*/2+*+*+*"` → `ingest_log` bertambah, data hari ini muncul.

---

## 6. Fase 4 — App Flutter

### 6.1 Ruang lingkup MVP
- Login sederhana: simpan URL Worker + `INGEST_TOKEN` di `flutter_secure_storage` (layar setup sekali).
- Minta izin Health Connect: steps, heart rate, sleep session, exercise session, oxygen saturation.
- Sinkronisasi background tiap ~1 jam (`workmanager`, periodic task). Juga ada tombol "Sync sekarang".
- Simpan cursor `lastSyncedAt` per jenis data, lalu tarik dari `cursor - 2 jam` (overlap aman karena upsert).
- Layar ringkas: hari ini (langkah, tidur semalam, resting HR) yang dibaca dari `GET /api/daily`, plus status sinkron terakhir.

### 6.2 Paket
- `health` (pub.dev): membaca Health Connect. Plugin ini sudah membungkus API native, jadi **tidak perlu Kotlin** untuk MVP.
- `workmanager`, `http`, `flutter_secure_storage`, `riverpod` (state).

### 6.3 Pemetaan Health Connect → payload `/ingest`
| Health Connect | Payload |
|---|---|
| `STEPS` (interval) | pecah per menit; kalau interval > 1 menit, taruh di menit awal |
| `HEART_RATE` (samples) | `heart_rate`, bulatkan ke menit, ambil rata-rata per menit |
| `SLEEP_SESSION` + stages | `sleep` per stage (`light/deep/rem/awake`; stage lain → lewati) |
| `WORKOUT` / exercise session | `activities` |
| `BLOOD_OXYGEN` | `spo2` |

- Konversi semua waktu UTC → WIB (`+07:00`), format `YYYY-MM-DD HH:MM:SS`.
- `source: "flutter_healthconnect"`.
- Data yang sama juga datang dari jalur Drive. Upsert memakai primary key waktu, jadi baris terakhir menang. Itu tidak masalah karena keduanya berasal dari Huawei Health. Kalau ada selisih nilai, catat di README sebagai temuan.

### 6.4 Catatan Android
- Health Connect mewajibkan activity untuk menampilkan rationale izin (`ACTION_SHOW_PERMISSIONS_RATIONALE`) dan deklarasi izin di `AndroidManifest.xml`. Ikuti README paket `health` versi terbaru.
- Akses data **lebih dari 30 hari ke belakang** butuh izin `READ_HEALTH_DATA_HISTORY`. Backfill lama tetap lewat Fase 1.
- Pembacaan Health Connect di background butuh izin `READ_HEALTH_DATA_IN_BACKGROUND` (Android 14+). Bila tidak tersedia, sinkronisasi terjadi saat app dibuka.
- Matikan battery optimization untuk app ini (beri tautan ke setelan dari layar setup).

### ✅ Checkpoint Fase 4
Selesai tenis → buka app → "Sync sekarang" → aktivitas muncul di D1 dengan `source = flutter_healthconnect`.

---

## 7. Portofolio

README memuat:
- Masalah: Huawei Health tertutup, tidak sinkron ke Google, dan Health Kit butuh app yang rilis di AppGallery.
- Solusi + diagram arsitektur (Mermaid).
- Keputusan teknis: kenapa D1, kenapa upsert idempoten, kenapa MCP, dan cara menjaga query read-only.
- Screenshot dashboard di Claude dan app Flutter.
- Bagian "What I'd do next": parsing file FIT untuk zona detak jantung per sesi, tren beban gym vs pemulihan.

**Privasi:** repo publik **tanpa data asli**. Fixture test memakai angka contoh. Token dan URL Worker tidak di-commit.

---

## 8. Cara mengeksekusi dengan Claude Code

Prompt pembuka per sesi:

> Baca `PLAN.md`. Kerjakan **Fase N** saja. Mulai dari test untuk parser/logika, lalu implementasi. Jalankan semua test sebelum selesai. Berhenti di Checkpoint Fase N dan tampilkan perintah verifikasi yang harus saya jalankan. Jangan deploy atau menjalankan perintah `--remote` tanpa konfirmasi saya.

Urutan sesi yang disarankan:
1. Fase 1a: scaffold monorepo + `healthsync-parser` + test (pakai fixture dari §1).
2. Fase 1b: Worker, migrasi, `/ingest`, logika sesi tidur + test (`@cloudflare/vitest-pool-workers`).
3. Fase 1c: script backfill → deploy → backfill → Checkpoint.
4. Fase 2: MCP + OAuth → konek ke Claude → Checkpoint.
5. Fase 3 (opsional).
6. Fase 4: Flutter.

## 9. Keputusan yang masih terbuka

- [ ] Nama repo dan apakah dibuat publik sejak awal.
- [ ] Subdomain Worker (atau custom domain).
- [ ] Fase 3 dikerjakan, atau langsung lompat ke Flutter.
- [ ] Ambang `is_nap` (default: < 3 jam dan mulai 09:00–18:00) sudah sesuai kebiasaan tidurmu?
- [ ] Sesi gym: apakah dicatat di Band 10 sebagai aktivitas (misalnya `STRENGTH_TRAINING`) supaya ikut tercatat?
