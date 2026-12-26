export class SqlRejected extends Error {}

export const MAX_ROWS = 5000;

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|vacuum|reindex|analyze|begin|commit|rollback|savepoint|replace\s+into)\b/i;

/** Splits SQL into code with comments removed, and the same code with quoted text blanked out. */
function scan(sql: string): { code: string; bare: string } {
  let code = "";
  let bare = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new SqlRejected("unterminated comment");
      i = end + 2;
      code += " ";
      bare += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      for (;;) {
        j = sql.indexOf(close, j);
        if (j === -1) throw new SqlRejected("unterminated quote");
        if (close !== "]" && sql[j + 1] === close) { j += 2; continue; }
        break;
      }
      code += sql.slice(i, j + 1);
      bare += " q ";
      i = j + 1;
      continue;
    }
    code += c;
    bare += c;
    i++;
  }
  return { code, bare };
}

/**
 * D1 has no read-only user, so this keeps the MCP `query` tool to one SELECT.
 * Running it as a subquery also makes SQLite itself refuse anything that is
 * not a SELECT, and caps the number of rows.
 */
export function readOnlySql(sql: string): string {
  const { code, bare } = scan(sql);
  const body = code.trim().replace(/;\s*$/, "").trim();
  const check = bare.trim().replace(/;\s*$/, "").trim();
  if (!check) throw new SqlRejected("empty query");
  if (check.includes(";")) throw new SqlRejected("only one statement is allowed");
  if (!/^(select|with)\b/i.test(check)) throw new SqlRejected("only SELECT or WITH queries are allowed");
  const bad = FORBIDDEN.exec(check);
  if (bad) throw new SqlRejected(`keyword not allowed: ${bad[1]!.toUpperCase()}`);
  let depth = 0;
  for (const ch of check) {
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) break;
  }
  if (depth !== 0) throw new SqlRejected("unbalanced parentheses");
  return `SELECT * FROM (\n${body}\n) LIMIT ${MAX_ROWS}`;
}
