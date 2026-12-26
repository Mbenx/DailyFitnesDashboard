import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_ROWS, readOnlySql } from "../src/readonly-sql";

const run = (sql: string) => env.DB.prepare(readOnlySql(sql)).all().then((r) => r.results);

describe("readOnlySql", () => {
  it.each([
    ["insert", "INSERT INTO steps VALUES ('x', 1, 'x')"],
    ["delete", "DELETE FROM steps"],
    ["pragma", "PRAGMA table_info(steps)"],
    ["second statement", "SELECT 1; DROP TABLE steps"],
    ["write behind a CTE", "WITH a AS (SELECT 1) DELETE FROM steps"],
    ["write behind a comment", "SELECT 1 /* x */; -- y\nDELETE FROM steps"],
    ["closing the wrapper", "SELECT 1) UNION SELECT (2"],
    ["unterminated quote", "SELECT 'abc"],
    ["unterminated comment", "SELECT 1 /* abc"],
    ["empty", "  -- nothing"],
  ])("rejects %s", (_name, sql) => {
    expect(() => readOnlySql(sql)).toThrow();
  });

  it("allows keywords and semicolons inside quotes, and replace()", async () => {
    expect(await run("SELECT 'drop; delete' AS a, replace('abc', 'b', 'x') AS b;")).toEqual([{ a: "drop; delete", b: "axc" }]);
    expect(await run("SELECT 'it''s -- fine' AS a -- trailing")).toEqual([{ a: "it's -- fine" }]);
  });

  it("keeps ORDER BY, supports WITH and caps rows", async () => {
    expect(await run("WITH t(n) AS (VALUES (2),(3),(1)) SELECT n FROM t ORDER BY n DESC")).toEqual([{ n: 3 }, { n: 2 }, { n: 1 }]);
    const many = await run("WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 6000) SELECT n FROM t");
    expect(many).toHaveLength(MAX_ROWS);
  });
});
