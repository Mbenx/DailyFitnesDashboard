import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  addSeconds, chunkBatch, batchSize, detectKind, granularity, isIgnoredFile, mergeBatches, normalizeTs, parseFile,
} from "../src/index";

const fx = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");
const parse = (name: string) => parseFile(name, fx(name));

describe("helpers", () => {
  it("normalises Health Sync timestamps", () => {
    expect(normalizeTs("2026.01.15 08:00:00")).toBe("2026-01-15 08:00:00");
    expect(normalizeTs("2026-01-15 08:00")).toBe("2026-01-15 08:00:00");
    expect(normalizeTs("08:00:00")).toBeNull();
  });
  it("adds seconds across midnight", () => {
    expect(addSeconds("2026-01-16 23:20:00", 2520)).toBe("2026-01-17 00:02:00");
  });
  it("classifies file granularity", () => {
    expect(granularity("Langkah 2026.01.21 Huawei Health.csv")).toBe("daily");
    expect(granularity("Tidur 2026.11.30 13.45 Huawei Health.csv")).toBe("daily");
    expect(granularity("Langkah 03-2026 Huawei Health.csv")).toBe("weekly");
    expect(granularity("Langkah November 2026 Huawei Health.csv")).toBe("monthly");
    expect(granularity("TENNIS 2026.01.21 10.00.csv")).toBe("activity");
  });
  it("ignores FIT/TCX/GPX files", () => {
    expect(isIgnoredFile("2026.01.21 10.00-TENNIS.fit")).toBe(true);
    expect(isIgnoredFile("2026.01.21 10.00-TENNIS.tcx")).toBe(true);
    expect(isIgnoredFile("TENNIS 2026.01.21 10.00.csv")).toBe(false);
  });
  it("detects kind from the header before the file name", () => {
    expect(detectKind("whatever.csv", "Tanggal,Waktu,Detak jantung,Sumber")).toBe("heart_rate");
    expect(detectKind("Langkah x.csv", "Tanggal,Waktu,Sesuatu")).toBe("steps");
    expect(detectKind("Berat badan 2026.01.22 Huawei Health.csv", "Tanggal,Waktu,Berat (kg),Lemak tubuh (%)")).toBe("body");
  });
});

describe("parseFile", () => {
  it("parses steps", () => {
    const r = parse("Langkah 2026.01.15 Huawei Health.csv");
    expect(r.kind).toBe("steps");
    expect(r.batch.steps).toEqual([
      { ts: "2026-01-15 08:00:00", steps: 10 },
      { ts: "2026-01-15 08:01:00", steps: 20 },
      { ts: "2026-01-15 08:02:00", steps: 30 },
    ]);
    expect(r.warnings).toEqual([]);
  });

  it("drops out-of-range heart rate with a warning instead of throwing", () => {
    const r = parse("Detak jantung 2026.01.21 Huawei Health.csv");
    expect(r.batch.heart_rate).toHaveLength(2);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/out of range/);
  });

  it("parses sleep stages, skips unknown stages", () => {
    const r = parse("Tidur 03-2026 Huawei Health.csv");
    expect(r.kind).toBe("sleep");
    expect(r.batch.sleep).toHaveLength(5);
    expect(r.batch.sleep[0]).toEqual({ start_ts: "2026-01-16 13:00:00", duration_s: 3600, stage: "light" });
    expect(r.warnings.some((w) => w.includes("unknown sleep stage"))).toBe(true);
  });

  it("parses an activity summary with nulls", () => {
    const r = parse("TENNIS 2026.01.21 10.00.csv");
    expect(r.kind).toBe("activity");
    expect(r.batch.activities[0]).toEqual({
      type: "TENNIS", name: null, start_ts: "2026-01-21 10:00:00",
      elapsed_s: 3600, active_s: 3000, distance_km: 0, kcal: 300, steps: 0,
      hr_avg: 140, hr_max: 160, source_app: null,
    });
  });

  it("parses SpO2 and accepts header-only files", () => {
    expect(parse("Saturasi oksigen 03-2026 Huawei Health.csv").batch.spo2).toEqual([{ ts: "2026-01-19 12:00:00", pct: 96 }]);
    const empty = parse("Saturasi oksigen 2026.01.21 Huawei Health.csv");
    expect(batchSize(empty.batch)).toBe(0);
    expect(empty.warnings).toEqual([]);
  });

  it("parses body composition with whatever columns exist", () => {
    const r = parseFile("Berat badan 2026.01.22 Huawei Health.csv",
      "Tanggal,Waktu,Berat (kg),Lemak tubuh (%),BMI\n2026.01.22 06:10:00,06:10:00,70.5,20.5,22.5\n");
    expect(r.batch.body).toEqual([{ ts: "2026-01-22 06:10:00", weight_kg: 70.5, body_fat_pct: 20.5, bmi: 22.5, muscle_kg: null, bone_kg: null, water_pct: null }]);
  });

  it("returns nothing for FIT files", () => {
    expect(parseFile("x.fit", "binary").kind).toBeNull();
  });
});

describe("overlapping files", () => {
  it("daily + weekly merge to unique rows", () => {
    const merged = mergeBatches(
      parse("Langkah 03-2026 Huawei Health.csv").batch,
      parse("Langkah 2026.01.15 Huawei Health.csv").batch,
    );
    expect(merged.steps).toHaveLength(4);
  });

  it("chunks big batches", () => {
    const b = parse("Langkah 03-2026 Huawei Health.csv").batch;
    const chunks = chunkBatch(b, 3);
    expect(chunks.map(batchSize)).toEqual([3, 1]);
  });
});
