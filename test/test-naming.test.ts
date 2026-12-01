import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// 需要 PG 的測試必須命名為 *.integration.test.ts（P1 計畫 §0.2 命名規則）；根 test/ 不在掃描範圍
const root = fileURLToPath(new URL("..", import.meta.url));
const pgImport = /\bfrom\s+["']pg["']/u;
const pgEnvName = String.raw`(?:TEST_DATABASE_URL|DATABASE_URL|CHECKPOINT_TEST_[A-Z0-9_]+)`;
const pgEnvRead = new RegExp(String.raw`process\.env(?:\.${pgEnvName}\b|\[\s*["']${pgEnvName}["']\s*\])|\{[^}]*\b${pgEnvName}\b[^}]*\}\s*=\s*process\.env\b`, "u");

function namingViolations(path: string, source: string | null): string[] {
  if (path.endsWith(".integration.ts")) return [`${path}: helper or test ends with .integration.ts but not .integration.test.ts`];
  if (!path.endsWith(".test.ts") || path.endsWith(".integration.test.ts") || source === null) return [];
  const violations: string[] = [];
  if (pgImport.test(source)) violations.push(`${path}: imports pg outside *.integration.test.ts`);
  if (pgEnvRead.test(source)) violations.push(`${path}: reads a PostgreSQL environment variable outside *.integration.test.ts`);
  return violations;
}

// canonical SQLite 的 suite 只在鎖定的 Node 小版本上執行（support/sqlite-suite.ts）。
// 既有的靜態匯出測試（apps/data、packages/domain 直接用 node:sqlite）不在此限。
const canonicalSqliteImport = /["'](?:@riftversus\/database\/sqlite|[./]*\/src\/sqlite\/[^"']+)["']/u;

function sqliteGateViolations(path: string, source: string): string[] {
  if (!path.endsWith(".test.ts") || path.endsWith(".integration.test.ts")) return [];
  const usesCanonicalSqlite = canonicalSqliteImport.test(source) || (path.startsWith("packages/database/") && source.includes('"node:sqlite"'));
  if (!usesCanonicalSqlite) return [];
  return /\bdescribe\(|\bdescribe\.(?!skip\b)/u.test(source) || !source.includes("describeSqlite")
    ? [`${path}: canonical SQLite suites must use describeSqlite instead of describe`]
    : [];
}

async function* walk(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

async function workspaceTestFiles(): Promise<string[]> {
  const files: string[] = [];
  for (const group of ["apps", "packages"]) {
    for (const workspace of await readdir(join(root, group), { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue;
      const testDirectory = join(root, group, workspace.name, "test");
      try {
        for await (const file of walk(testDirectory)) files.push(relative(root, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return files.sort();
}

describe("test naming guard", () => {
  it("detects pg imports, PostgreSQL env reads and misnamed integration files", () => {
    expect(namingViolations("packages/x/test/a.test.ts", 'import pg from "pg";')).toHaveLength(1);
    expect(namingViolations("packages/x/test/a.test.ts", "const url = process.env.TEST_DATABASE_URL;")).toHaveLength(1);
    expect(namingViolations("packages/x/test/a.test.ts", 'const url = process.env["DATABASE_URL"];')).toHaveLength(1);
    expect(namingViolations("packages/x/test/a.test.ts", "const { CHECKPOINT_TEST_SOURCE_DATABASE_URL: url } = process.env;")).toHaveLength(1);
    expect(namingViolations("apps/x/test/a.integration.ts", null)).toHaveLength(1);
    expect(namingViolations("packages/x/test/a.integration.test.ts", 'import pg from "pg"; process.env.TEST_DATABASE_URL;')).toEqual([]);
    // 測試資料物件中的 DATABASE_URL 鍵不是讀取環境變數
    expect(namingViolations("apps/x/test/a.test.ts", 'loadSyncConfig({ DATABASE_URL: "postgresql://example.test/db" });')).toEqual([]);
    expect(namingViolations("apps/x/test/a.test.ts", 'import { Kysely } from "kysely"; const pgLike = "pg";')).toEqual([]);
  });

  it("detects canonical SQLite suites that bypass the pinned Node gate", () => {
    const gated = 'import { x } from "../src/sqlite/db.js"; describeSqlite("a", () => {});';
    expect(sqliteGateViolations("packages/database/test/a.test.ts", gated)).toEqual([]);
    expect(sqliteGateViolations("packages/database/test/a.test.ts", gated.replace("describeSqlite(", "describe("))).toHaveLength(1);
    expect(sqliteGateViolations("apps/data/test/a.test.ts", 'import { x } from "@riftversus/database/sqlite"; describe("a", () => {});')).toHaveLength(1);
    expect(sqliteGateViolations("packages/database/test/a.test.ts", 'import "node:sqlite"; describe.each([1])("a", () => {});')).toHaveLength(1);
    expect(sqliteGateViolations("apps/data/test/export-snapshot.test.ts", 'import "node:sqlite"; describe("a", () => {});')).toEqual([]);
  });

  it("gates every canonical SQLite workspace suite on the pinned Node minor", async () => {
    const violations: string[] = [];
    for (const file of await workspaceTestFiles()) {
      if (file.endsWith(".test.ts")) violations.push(...sqliteGateViolations(file, await readFile(join(root, file), "utf8")));
    }
    expect(violations).toEqual([]);
  });

  it("keeps every PostgreSQL-dependent workspace test in *.integration.test.ts", async () => {
    const files = await workspaceTestFiles();
    expect(files).toContain(join("packages", "database", "test", "sqlite-driver.test.ts"));
    const violations: string[] = [];
    for (const file of files) {
      const source = file.endsWith(".test.ts") ? await readFile(join(root, file), "utf8") : null;
      violations.push(...namingViolations(file, source));
    }
    expect(violations).toEqual([]);
  });
});
