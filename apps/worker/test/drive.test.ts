import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildListQuery, getAccessToken, selectFiles, syncDrive, type DriveFile } from "../src/drive";

const FILES: Record<string, { name: string; modifiedTime: string; body: string }> = {
  a: { name: "Langkah 2026.01.22 Huawei Health.csv", modifiedTime: "2026-01-22T08:00:00.000Z", body: "Tanggal,Waktu,Langkah\n2026.01.22 07:00:00,07:00:00,100\n" },
  b: { name: "Langkah 03-2026 Huawei Health.csv", modifiedTime: "2026-01-22T08:01:00.000Z", body: "Tanggal,Waktu,Langkah\n2026.01.22 07:00:00,07:00:00,100\n" },
  c: { name: "TENNIS 2026.01.21 10.00.csv", modifiedTime: "2026-01-22T08:02:00.000Z", body: "Aplikasi sumber,Jenis aktivitas,Nama aktivitas,Tanggal,Waktu,Waktu berlalu,Waktu aktif,Jarak (km),Kalori (kkal),Langkah,Detak jantung rata-rata,Detak jantung maksimum\nnull,TENNIS,null,2026.01.21 10:00:00,10:00:00,3600,3000,0.0,300.0,0,140,160\n" },
  d: { name: "2026.01.21 10.00-TENNIS.fit", modifiedTime: "2026-01-22T08:03:00.000Z", body: "binary" },
};

function fakeGoogle(calls: string[]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    calls.push(url.pathname);
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "tok" });
    if (url.pathname === "/drive/v3/files") {
      const files = Object.entries(FILES).map(([id, f]) => ({ id, name: f.name, modifiedTime: f.modifiedTime }));
      return Response.json({ files });
    }
    const id = url.pathname.split("/").pop()!;
    return new Response(FILES[id]!.body);
  }) as typeof fetch;
}

const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const keys = (await crypto.subtle.generateKey({ ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"])) as CryptoKeyPair;
const pkcs8 = (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer;
const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(pkcs8))).replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`;
const driveEnv = () => ({ ...env, GOOGLE_SERVICE_ACCOUNT: JSON.stringify({ client_email: "sync@p.iam.gserviceaccount.com", private_key: pem }), DRIVE_FOLDER_IDS: "f1,f2" });

describe("drive sync", () => {
  it("signs in as the service account with a valid read-only JWT", async () => {
    let body = new URLSearchParams();
    const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      body = init!.body as URLSearchParams;
      return Response.json({ access_token: "tok" });
    }) as typeof fetch;
    expect(await getAccessToken(driveEnv(), fetcher, new Date("2026-01-22T09:00:00Z"))).toBe("tok");
    const [header, claims, signature] = body.get("assertion")!.split(".") as [string, string, string];
    const decode = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    expect(JSON.parse(decode(claims))).toMatchObject({ iss: "sync@p.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/drive.readonly", exp: Date.parse("2026-01-22T10:00:00Z") / 1000 });
    const sig = Uint8Array.from(decode(signature), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify(RSA.name, keys.publicKey, sig, new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
  });

  it("builds a parents/modifiedTime query", () => {
    expect(buildListQuery(["f1", "f2"], "2026-01-22T00:00:00Z")).toBe(
      "('f1' in parents or 'f2' in parents) and trashed = false and mimeType != 'application/vnd.google-apps.folder' and modifiedTime > '2026-01-22T00:00:00Z'",
    );
  });

  it("keeps only daily and activity CSVs", () => {
    const files: DriveFile[] = Object.entries(FILES).map(([id, f]) => ({ id, name: f.name, modifiedTime: f.modifiedTime }));
    expect(selectFiles(files).map((f) => f.id)).toEqual(["a", "c"]);
  });

  it("ingests new files once and skips unchanged ones on the next run", async () => {
    const calls: string[] = [];
    const r1 = await syncDrive(driveEnv(), fakeGoogle(calls), new Date("2026-01-22T09:00:00Z"));
    expect(r1.processed).toEqual(["Langkah 2026.01.22 Huawei Health.csv", "TENNIS 2026.01.21 10.00.csv"]);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM steps").first("n")).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM activities").first("n")).toBe(1);

    const calls2: string[] = [];
    const r2 = await syncDrive(driveEnv(), fakeGoogle(calls2), new Date("2026-01-22T11:00:00Z"));
    expect(r2.processed).toEqual([]);
    expect(r2.skipped_unchanged).toBe(2);
    expect(calls2.filter((p) => p.startsWith("/drive/v3/files/"))).toEqual([]); // no downloads
  });

  it("processes at most DRIVE_MAX_FILES_PER_RUN files and reports the rest", async () => {
    const r = await syncDrive({ ...driveEnv(), DRIVE_MAX_FILES_PER_RUN: "1" }, fakeGoogle([]), new Date("2026-01-22T09:00:00Z"));
    expect(r.processed).toHaveLength(1);
    expect(r.remaining).toBe(1);
  });
});
