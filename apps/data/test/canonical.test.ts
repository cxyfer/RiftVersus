// canonical 選擇器（P1 計畫任務 6）：四種 env 組合。env 以參數傳入，不讀寫 process.env，也不需要任何資料庫服務。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "@riftversus/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { describeSqlite } from "../../../packages/database/test/support/sqlite-suite.js";
import { openCanonicalRepository } from "../src/canonical.js";
import { runSnapshotCommand } from "../src/snapshot-commands.js";

const modules = vi.hoisted(() => ({ sqliteLoads: 0 }));

vi.mock("@riftversus/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@riftversus/database")>();
  return { ...actual, createDb: vi.fn() };
});
// 計數 SQLite canonical 模組是否被載入；factory 只在第一次 import 時執行
vi.mock("@riftversus/database/sqlite", async (importOriginal) => {
  modules.sqliteLoads += 1;
  return importOriginal();
});

const databaseUrl = "postgresql://fixture.invalid/riftversus";

const destroy = vi.fn(async () => undefined);

function prepare(): string {
  vi.clearAllMocks();
  vi.mocked(createDb).mockReturnValue({ destroy } as unknown as ReturnType<typeof createDb>);
  return mkdtempSync(join(tmpdir(), "riftversus-canonical-selector-"));
}

// 不開啟資料庫，所有 Node 版本都執行；必須排在選到 SQLite 的案例之前：模組載入後就留在快取
describe("canonical selector without a database file", () => {
  let directory: string;
  beforeEach(() => { directory = prepare(); });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("opens PostgreSQL from DATABASE_URL alone without loading the SQLite module", async () => {
    const canonical = await openCanonicalRepository({ DATABASE_URL: databaseUrl, CANONICAL_SQLITE_PATH: "" });
    expect(canonical.engine).toBe("postgres");
    expect(createDb).toHaveBeenCalledExactlyOnceWith({ databaseUrl });
    await canonical.close();
    expect(destroy).toHaveBeenCalledOnce();
    expect(modules.sqliteLoads).toBe(0);
  });

  it("keeps the snapshot export precondition message of the PostgreSQL path", async () => {
    for (const env of [{ DATABASE_URL: databaseUrl }, { OBJECT_STORE_DIR: directory }, {}]) {
      await expect(runSnapshotCommand("export", join(directory, "artifact"), env)).rejects.toThrow("Snapshot export requires DATABASE_URL and OBJECT_STORE_DIR.");
    }
    expect(createDb).not.toHaveBeenCalled();
    expect(modules.sqliteLoads).toBe(0);
  });

  it("fails closed when both canonical databases are configured", async () => {
    await expect(openCanonicalRepository({ DATABASE_URL: databaseUrl, CANONICAL_SQLITE_PATH: join(directory, "canonical.sqlite") }))
      .rejects.toThrow("CANONICAL_SQLITE_PATH and DATABASE_URL are both set; set exactly one.");
    expect(createDb).not.toHaveBeenCalled();
    expect(modules.sqliteLoads).toBe(0);
  });

  it("fails closed when no canonical database is configured", async () => {
    for (const env of [{}, { DATABASE_URL: " ", CANONICAL_SQLITE_PATH: "" }]) {
      await expect(openCanonicalRepository(env)).rejects.toThrow("No canonical database is configured; set CANONICAL_SQLITE_PATH or DATABASE_URL.");
    }
    expect(createDb).not.toHaveBeenCalled();
    expect(modules.sqliteLoads).toBe(0);
  });

});

describeSqlite("canonical selector on SQLite", () => {
  let directory: string;
  beforeEach(() => { directory = prepare(); });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("opens SQLite read-only from CANONICAL_SQLITE_PATH without any PostgreSQL connection", async () => {
    const { createSqliteDb, finalizeSingleFile, migrateSqliteToLatest } = await import("@riftversus/database/sqlite");
    const path = join(directory, "canonical.sqlite");
    const writer = createSqliteDb({ path, mode: "writer" });
    await migrateSqliteToLatest(writer);
    await finalizeSingleFile(writer);
    const canonical = await openCanonicalRepository({ CANONICAL_SQLITE_PATH: path });
    expect(canonical.engine).toBe("sqlite");
    expect("publishDataset" in canonical).toBe(false);
    await expect(canonical.getDatasetStatus()).resolves.toBeNull();
    await canonical.close();
    expect(createDb).not.toHaveBeenCalled();
    expect(modules.sqliteLoads).toBe(1);
  });
});
