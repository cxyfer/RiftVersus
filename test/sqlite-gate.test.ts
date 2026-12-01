import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { canonicalSqliteChain, canonicalSqliteDriver, sqliteGateViolations, type GateExemption } from "./sqlite-gate-guard.js";

const root = fileURLToPath(new URL("..", import.meta.url));

// --- 以記憶體中的檔案驗證規則 --------------------------------------------------

const base: Record<string, string> = {
  [canonicalSqliteDriver]: 'import { DatabaseSync } from "node:sqlite";',
  "packages/database/src/sqlite/index.ts": 'export { createSqliteDb } from "./db.js";\nexport { fold } from "./fold.js";',
  "packages/database/src/sqlite/fold.ts": "export const fold = 1;",
  "packages/database/src/index.ts": 'export const pg = 1;\nexport type { Db } from "./sqlite/db.js";',
  "apps/data/src/acceptance-cli.ts": 'import { createSqliteDb } from "@riftversus/database/sqlite";',
  "apps/data/src/canonical.ts": 'export const open = () => import("@riftversus/database/sqlite");',
  "apps/data/src/cli.ts": 'import { open } from "./canonical.js";',
  "apps/data/test/support/sqlite.ts": 'import { createSqliteDb } from "@riftversus/database/sqlite";',
};
const gate = 'import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";\n';
const path = "apps/data/test/a.test.ts";

function check(source: string, options: { file?: string; exemptions?: Record<string, GateExemption> } = {}) {
  const file = options.file ?? path;
  const files = { ...base, [file]: source };
  return sqliteGateViolations([file], async (name) => files[name] ?? null, options.exemptions ?? {});
}

describe("canonical SQLite gate rules", () => {
  it.each([
    ["a direct import", 'import "@riftversus/database/sqlite";'],
    ["a source module", 'import { run } from "../src/acceptance-cli.js";'],
    ["a dynamic import behind two modules", 'import { run } from "../src/cli.js";'],
    ["a test support module", 'import { harness } from "./support/sqlite.js";'],
    ["a built output path", 'import { run } from "../dist/acceptance-cli.js";'],
    ["vi.importActual", 'await vi.importActual("../src/canonical.js");'],
  ])("requires the gate when canonical SQLite is reachable through %s", async (_name, importLine) => {
    await expect(check(`${importLine}\ndescribe("a", () => {});`)).resolves.toEqual([expect.stringContaining('describe "a" must use describeSqlite')]);
    await expect(check(`${gate}${importLine}\ndescribeSqlite("a", () => { describe("nested", () => { it("b", () => {}); }); });`)).resolves.toEqual([]);
  });

  it.each([
    ["a type-only import", 'import type { Db } from "@riftversus/database/sqlite";'],
    ["a type-only re-export in a reached module", 'import { pg } from "@riftversus/database";'],
    ["a SQLite module that cannot open a database", 'import { fold } from "../../../packages/database/src/sqlite/fold.js";'],
    ["node:sqlite outside the database package", 'import { DatabaseSync } from "node:sqlite";'],
    ["an import written inside a string", "const fixture = 'import \"@riftversus/database/sqlite\";';"],
  ])("leaves %s ungated", async (_name, importLine) => {
    await expect(check(`${importLine}\ndescribe("a", () => {});`)).resolves.toEqual([]);
  });

  it("treats node:sqlite inside the database package as canonical", async () => {
    await expect(check('import "node:sqlite";\ndescribe.each([1])("a %s", () => {});', { file: "packages/database/test/a.test.ts" }))
      .resolves.toEqual([expect.stringContaining('describe "a %s"')]);
  });

  it.each([
    ["a top-level test", 'it("b", () => {});', 'it "b"'],
    ["a conditional suite", '(flag ? describe : describe.skip)("b", () => {});', 'describe "b"'],
    ["a suite inside a loop", 'for (const x of [1]) { describe("b", () => {}); }', 'describe "b"'],
    ["a top-level hook", "beforeAll(() => {});", "beforeAll outside describeSqlite"],
  ])("rejects %s next to a gated suite", async (_name, extra, message) => {
    await expect(check(`${gate}import "../src/cli.js";\ndescribeSqlite("a", () => {});\n${extra}`)).resolves.toEqual([expect.stringContaining(message)]);
  });

  it("ignores skipped suites and rejects a locally defined gate", async () => {
    await expect(check('import "../src/cli.js";\ndescribe.skip("a", () => {});')).resolves.toEqual([]);
    await expect(check('import "../src/cli.js";\nconst describeSqlite = describe;\ndescribeSqlite("a", () => {});'))
      .resolves.toEqual([expect.stringContaining("must be imported from support/sqlite-suite.js")]);
  });

  it("allows only the listed suites and fails on stale entries", async () => {
    const exemptions = { [path]: { ungated: ["pure"], reason: "fixture" } };
    const source = `${gate}import "../src/cli.js";\ndescribe("pure", () => { beforeEach(() => {}); });\ndescribeSqlite("a", () => {});`;
    await expect(check(source, { exemptions })).resolves.toEqual([]);
    await expect(check(`${source}\ndescribe("other", () => {});`, { exemptions })).resolves.toEqual([expect.stringContaining('describe "other"')]);
    await expect(check(source.replace('"pure"', '"renamed"'), { exemptions }))
      .resolves.toEqual([expect.stringContaining('describe "renamed"'), `${path}: stale exemption "pure"`]);
    await expect(check('describe("pure", () => {});', { exemptions }))
      .resolves.toEqual([expect.stringContaining("no longer reaches canonical SQLite")]);
  });

  it("rejects a consumer check that calls canonical SQLite", async () => {
    const file = "packages/sync/test/a.consumer.mjs";
    const source = 'import { createSqliteDb } from "@riftversus/database/sqlite";\nassert.equal(typeof createSqliteDb, "function");';
    await expect(check(source, { file })).resolves.toEqual([]);
    await expect(check(`${source}\ncreateSqliteDb({});`, { file })).resolves.toEqual([expect.stringContaining("must not call canonical SQLite (createSqliteDb)")]);
  });
});

// --- repo 現況 -----------------------------------------------------------------

async function* walk(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const child = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(child);
    else yield relative(root, child).split(sep).join("/");
  }
}

async function directories(group: string): Promise<string[]> {
  return (await readdir(join(root, group), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => `${group}/${entry.name}`);
}

async function read(file: string): Promise<string | null> {
  try {
    return await readFile(join(root, file), "utf8");
  } catch (error) {
    if (["ENOENT", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

describe("canonical SQLite gate", () => {
  it("opens canonical connections from a single module", async () => {
    const constructing: string[] = [];
    for (const workspace of [...await directories("apps"), ...await directories("packages")]) {
      for await (const file of walk(join(root, workspace, "src"))) {
        if ((await read(file))!.includes("new DatabaseSync(")) constructing.push(file);
      }
    }
    // export-snapshot.ts 與 sqlite-reader.ts 是既有的靜態公開成品，不是 canonical
    expect(constructing.sort()).toEqual(["apps/data/src/export-snapshot.ts", "apps/data/src/sqlite-reader.ts", canonicalSqliteDriver]);
  }, 30_000);

  it("gates every unit test that can reach canonical SQLite on the pinned Node minor", async () => {
    const files: string[] = [];
    for (const directory of [".", ...await directories("apps"), ...await directories("packages")]) {
      try {
        for await (const file of walk(join(root, directory, "test"))) files.push(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    // 確認間接匯入確實被追到
    await expect(canonicalSqliteChain("apps/data/test/cli.test.ts", read)).resolves.toContain(canonicalSqliteDriver);
    await expect(sqliteGateViolations(files, read)).resolves.toEqual([]);
  }, 30_000);
});
