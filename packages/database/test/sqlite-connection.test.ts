import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { sql, type Kysely } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createSqliteDb, finalizeSingleFile } from "../src/sqlite/db.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { baseRows } from "./fixtures/constraint-cases.js";
import { createTemporarySqlite, insertRow, toSqliteRow, type TemporarySqlite } from "./fixtures/sqlite-cases.js";
import { describeSqlite } from "./support/sqlite-suite.js";

async function pragma(db: Kysely<SqliteSchema>, name: string): Promise<unknown> {
  return Object.values((await sql.raw<Record<string, unknown>>(`pragma ${name}`).execute(db)).rows[0]!)[0];
}

const addCursor = (db: Kysely<SqliteSchema>, cursor_key: string) =>
  db.insertInto("source_cursors").values({ provider: "connection", cursor_key, cursor_value: "v" }).execute();

describeSqlite("sqlite connections", () => {
  let sqlite: TemporarySqlite;
  const opened: Array<Kysely<SqliteSchema>> = [];
  const open = (mode: "writer" | "readonly", path = sqlite.path) => {
    const db = createSqliteDb({ path, mode });
    opened.push(db);
    return db;
  };

  beforeEach(async () => { sqlite = await createTemporarySqlite(); });
  afterEach(async () => {
    for (const db of opened.splice(0)) await db.destroy();
    await sqlite.destroy();
  });

  it("sets and reads back every writer pragma on each new connection", async () => {
    for (const writer of [sqlite.db, open("writer")]) {
      expect(await pragma(writer, "foreign_keys")).toBe(1);
      expect(await pragma(writer, "busy_timeout")).toBe(5000);
      expect(await pragma(writer, "journal_mode")).toBe("wal");
      expect(await pragma(writer, "synchronous")).toBe(1);
      expect(await pragma(writer, "recursive_triggers")).toBe(1);
      expect(await pragma(writer, "trusted_schema")).toBe(1);
    }
  });

  it("applies foreign_keys and busy_timeout to readonly connections without touching the journal mode", async () => {
    const reader = open("readonly");
    expect(await pragma(reader, "foreign_keys")).toBe(1);
    expect(await pragma(reader, "busy_timeout")).toBe(5000);
    const single = join(sqlite.directory, "single.sqlite");
    const raw = new DatabaseSync(single);
    raw.exec("create table t(x integer) strict");
    raw.close();
    expect(await pragma(open("readonly", single), "journal_mode")).toBe("delete");
  });

  it("does not create a missing database in readonly mode", async () => {
    const missing = join(sqlite.directory, "missing.sqlite");
    await expect(sql`select 1`.execute(createSqliteDb({ path: missing, mode: "readonly" }))).rejects.toThrow("unable to open database file");
    expect(existsSync(missing)).toBe(false);
  });

  it("rejects every write on a readonly connection while the writer is open", async () => {
    await addCursor(sqlite.db, "kept");
    const reader = open("readonly");
    const rejection = { errcode: 8, message: "attempt to write a readonly database" };
    await expect(addCursor(reader, "other")).rejects.toMatchObject(rejection);
    await expect(reader.updateTable("source_cursors").set({ cursor_value: "x" }).execute()).rejects.toMatchObject(rejection);
    await expect(reader.deleteFrom("source_cursors").execute()).rejects.toMatchObject(rejection);
    expect(await reader.selectFrom("source_cursors").select(["cursor_key", "cursor_value"]).execute()).toEqual([{ cursor_key: "kept", cursor_value: "v" }]);
  });

  it("waits for the busy timeout before a second writer gets SQLITE_BUSY", { timeout: 20_000 }, async () => {
    const second = open("writer");
    await sql`select 1`.execute(second);
    // writer 的交易控制由 wrapper 獨占：兩邊都經 withWriteTransaction 取得 BEGIN IMMEDIATE
    await withWriteTransaction(sqlite.db, async () => {
      const started = performance.now();
      await expect(withWriteTransaction(second, async () => "never")).rejects.toMatchObject({ errcode: 5, message: "database is locked" });
      expect(performance.now() - started).toBeGreaterThanOrEqual(4500);
    });
    // BEGIN 因 BUSY 失敗時範圍必須釋放，同一個 handle 之後仍可開新的寫入交易
    await expect(withWriteTransaction(second, async () => "reopened")).resolves.toBe("reopened");
  });

  it("finalizes into a single verified file and closes the connection", async () => {
    await addCursor(sqlite.db, "kept");
    expect(readdirSync(sqlite.directory).sort()).toEqual(["canonical.sqlite", "canonical.sqlite-shm", "canonical.sqlite-wal"]);
    await finalizeSingleFile(sqlite.db);
    expect(readdirSync(sqlite.directory)).toEqual(["canonical.sqlite"]);
    await expect(sql`select 1`.execute(sqlite.db)).rejects.toThrow("driver has already been destroyed");
    const raw = new DatabaseSync(sqlite.path, { readOnly: true });
    try {
      expect({ ...raw.prepare("pragma journal_mode").get() }).toEqual({ journal_mode: "delete" });
      expect({ ...raw.prepare("pragma integrity_check").get() }).toEqual({ integrity_check: "ok" });
      expect(raw.prepare("pragma foreign_key_check").all()).toEqual([]);
      expect({ ...raw.prepare("select count(*) as n from source_cursors").get() }).toEqual({ n: 1 });
    } finally {
      raw.close();
    }
  });

  it("refuses to finalize a database with foreign key violations and still closes it", async () => {
    await sql`pragma foreign_keys = off`.execute(sqlite.db);
    // 缺父列；選不受 entity kind trigger 保護的表
    await insertRow(sqlite.db, "coverage_status", toSqliteRow("coverage_status", baseRows.coverage_status!));
    await expect(finalizeSingleFile(sqlite.db)).rejects.toThrow("SQLite foreign_key_check failed in: coverage_status");
    await expect(sql`select 1`.execute(sqlite.db)).rejects.toThrow("driver has already been destroyed");
  });

  it("refuses to finalize while another connection keeps the file open", { timeout: 20_000 }, async () => {
    await addCursor(sqlite.db, "kept");
    await sql`select 1 from source_cursors`.execute(open("writer"));
    await expect(finalizeSingleFile(sqlite.db)).rejects.toMatchObject({ message: "database is locked" });
  });

  it("rejects trailing statements instead of silently dropping them", async () => {
    await expect(sql.raw("insert into source_cursors (provider, cursor_key, cursor_value) values ('a', 'b', 'c'); delete from source_cursors").execute(sqlite.db))
      .rejects.toThrow("SQLite queries must contain exactly one statement.");
    expect(await sqlite.db.selectFrom("source_cursors").selectAll().execute()).toEqual([]);
    await expect(sql.raw("select 1 as x; -- trailing\n /* comment */ ").execute(sqlite.db)).resolves.toMatchObject({ rows: [{ x: 1 }] });
    // 大量註解後接第二段時仍須立即拒絕
    await expect(sql.raw(`select 1; ${"-- ----------------------------------------\n/* * ** */ ".repeat(20)}select 2`).execute(sqlite.db))
      .rejects.toThrow("exactly one statement");
  });

  it("rejects object parameters that the driver would treat as named bindings", async () => {
    await expect(sql`select ${{}} as first, ${"second"} as second`.execute(sqlite.db)).rejects.toThrow("SQLite parameters must be scalar values");
  });

  it("does not stream, so no statement can run after its caller returns", async () => {
    await addCursor(sqlite.db, "kept");
    const consume = async () => {
      for await (const row of sqlite.db.selectFrom("source_cursors").selectAll().stream()) return row;
      return undefined;
    };
    await expect(consume()).rejects.toThrow("Streaming SQLite queries is not supported.");
  });

  it("returns RETURNING rows and affected row counts", async () => {
    expect(await sqlite.db.insertInto("source_cursors").values({ provider: "connection", cursor_key: "r", cursor_value: "v" }).returning("cursor_key").execute())
      .toEqual([{ cursor_key: "r" }]);
    expect(await sqlite.db.updateTable("source_cursors").set({ cursor_value: "w" }).executeTakeFirstOrThrow()).toMatchObject({ numUpdatedRows: 1n });
  });
});
