import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { sql } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import { encodeGeneration, encodeTimestamp, maxGeneration } from "../src/sqlite/codec.js";
import { createSqliteDb } from "../src/sqlite/db.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import { entityKindMessage, entityKindReferences } from "../src/sqlite/triggers.js";
import { baseRows, parentIds, type Row, type Value } from "./fixtures/constraint-cases.js";
import { createTemporarySqlite, inRollback, insertRow, readInventory, runSqliteCase, toSqliteRow, type TemporarySqlite } from "./fixtures/sqlite-cases.js";
import { columnDispositions, knownDifferences, sqliteOnly } from "./fixtures/sqlite-constraint-map.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const inventory = readInventory();

// 每種型別必須被 DB 拒絕的值
const invalidValues: Record<string, readonly Value[]> = {
  uuid: ["not-a-uuid", "C2000000-0000-4000-8000-00000000000A", "{c2000000-0000-4000-8000-000000000001}", "c2000000000040008000000000000001", ""],
  date: ["2026-1-01", "20260101", "2026-13-01", "2026-02-30", "0000-01-01", "2026-01-01 ", "now"],
  timestamp: [
    "2026-01-01T00:00:00.000Z", "2026-02-30T00:00:00.000000Z", "2026-01-01 00:00:00.000000Z", "2026-01-01T00:00:00.000000+00:00",
    "2026-01-01T00:00:00.000000", "2026-01-01T24:00:00.000000Z", "2026-01-01T23:60:00.000000Z", "0000-01-01T00:00:00.000000Z", "now",
  ],
  json: ["{", "{a:1}", "[1,]", "'x'", ""],
  boolean: [2, -1],
  smallint: [32768, -32769],
  integer: [2147483648, -2147483649],
};

/** 由 PG 盤點與 SQLite 專用欄位推得所有帶型別 CHECK 的欄位。 */
function typedColumns(): Array<{ table: string; column: string; type: string; suffix: string }> {
  const fromPg = inventory.columns.flatMap((item) => {
    const type = item.dataType === "timestamp with time zone" ? "timestamp" : item.dataType === "jsonb" ? "json" : item.dataType;
    if (invalidValues[type] === undefined) return [];
    const disposition = columnDispositions[item.table]![item.name]!;
    const column = disposition.disposition === "replaced" ? disposition.replacement : item.name;
    const suffix = ["boolean", "smallint", "integer"].includes(type) ? "range" : type;
    return [{ table: item.table, column, type, suffix }];
  });
  const added = Object.entries(sqliteOnly.columns).flatMap(([table, columns]) => Object.entries(columns)
    .flatMap(([column, definition]) => (definition.check === undefined ? [] : [{ table, column, type: definition.check, suffix: definition.check }])));
  return [...fromPg, ...added];
}

describeSqlite("sqlite baseline schema", () => {
  let sqlite: TemporarySqlite;
  beforeEach(async () => { sqlite = await createTemporarySqlite({ parents: true }); });
  afterEach(async () => { await sqlite.destroy(); });

  it("creates the 21 canonical tables and 2 reservation tables, all STRICT", async () => {
    const tables = await sql<{ name: string; strict: number }>`select name, strict from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite\\_%' escape '\\' order by name`.execute(sqlite.db);
    expect(tables.rows.map((table) => table.name)).toEqual([...new Set(inventory.columns.map((item) => item.table)), ...Object.keys(sqliteOnly.tables)].sort());
    expect(tables.rows).toHaveLength(23);
    expect(tables.rows.filter((table) => table.strict !== 1)).toEqual([]);
  });

  it.each(typedColumns())("rejects invalid $type values in $table.$column", async ({ table, column, type, suffix }) => {
    const reference = entityKindReferences[table]?.find((item) => item.column === column);
    if (reference !== undefined) {
      // BEFORE trigger 先於 CHECK：先確認完整 schema 由 entity kind trigger 拒絕，再從這個暫存 DB 移除它，單獨驗證型別 CHECK
      for (const value of invalidValues[type]!) {
        await expect(runSqliteCase(sqlite.db, table, { ...baseRows[table]!, [column]: value }), JSON.stringify(value))
          .rejects.toThrow(`${entityKindMessage(table, column, reference.kind)}missing`);
      }
      await sql.raw(`drop trigger ${table}_require_entity_kinds_before_insert`).execute(sqlite.db);
    }
    for (const value of invalidValues[type]!) {
      const row: Row = { ...baseRows[table]!, [column]: value };
      expect(await runSqliteCase(sqlite.db, table, row), JSON.stringify(value)).toEqual({ kind: "check", constraint: `${table}_${column}_${suffix}` });
    }
  });

  it("fills every defaulted timestamp with a value that satisfies its format check", async () => {
    const defaulted = inventory.columns.filter((item) => item.default === "now()").map((item) => ({ table: item.table, column: item.name }));
    expect(defaulted).toHaveLength(9);
    for (const { table, column } of defaulted) {
      expect(baseRows[table], `${table} base row`).not.toHaveProperty(column);
      const value = await inRollback(sqlite.db, async (db) => {
        await insertRow(db, table, toSqliteRow(table, baseRows[table]!));
        return (await sql<{ value: string }>`select ${sql.ref(column)} as value from ${sql.table(table)} where rowid = last_insert_rowid()`.execute(db)).rows[0]!.value;
      });
      expect(value, `${table}.${column}`).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}000Z$/u);
      expect(Math.abs(Date.now() - Date.parse(value))).toBeLessThan(60_000);
    }
  });

  it("round-trips microseconds and sorts timestamp text chronologically", async () => {
    const inputs = [
      "2024-01-02T00:00:00Z", "2024-01-01T00:00:00.000001Z", "2024-01-01T08:00:00.000002+08:00", "2024-01-01T00:00:00Z", "2023-12-31T23:59:59.999999Z",
    ];
    const stored = await inRollback(sqlite.db, async (db) => {
      for (const [index, input] of inputs.entries()) {
        await insertRow(db, "source_cursors", { provider: "order", cursor_key: String(index), cursor_value: input, updated_at: encodeTimestamp(input) });
      }
      return (await sql<{ updated_at: string }>`select updated_at from source_cursors where provider = 'order' order by updated_at`.execute(db)).rows;
    });
    expect(stored.map((row) => row.updated_at)).toEqual([
      "2023-12-31T23:59:59.999999Z", "2024-01-01T00:00:00.000000Z", "2024-01-01T00:00:00.000001Z", "2024-01-01T00:00:00.000002Z", "2024-01-02T00:00:00.000000Z",
    ]);
  });

  it("round-trips the generation sentinel as BigInt and keeps other integers as numbers", async () => {
    await inRollback(sqlite.db, async (db) => {
      const { publication_generation: explicit, ...defaulted } = baseRows.series_facts!;
      expect(explicit).toBe("0");
      await insertRow(db, "series_facts", toSqliteRow("series_facts", { ...defaulted, retired_generation: String(encodeGeneration(maxGeneration)) }));
      const series = await db.selectFrom("series_facts").select(["publication_generation", "retired_generation as retired", "best_of"]).where("source_key", "=", "new-series").executeTakeFirstOrThrow();
      expect(series).toEqual({ publication_generation: maxGeneration, retired: maxGeneration, best_of: 5 });
      // 別名與子查詢仍依來源欄位判定；運算式以結果名稱判定
      const derived = await sql`select (select generation from dataset_versions) as latest, coalesce(max(generation), -1) as "latestPublicationGeneration", count(*) as total from dataset_versions`.execute(db);
      expect(derived.rows).toEqual([{ latest: 1n, latestPublicationGeneration: 1n, total: 1 }]);
      const empty = await sql`select coalesce(max(generation), -1) as latest_publication_generation from dataset_versions where 0`.execute(db);
      expect(empty.rows).toEqual([{ latest_publication_generation: -1n }]);
    });
  });

  it("fails closed when a non-generation integer exceeds the safe range", async () => {
    await inRollback(sqlite.db, async (db) => {
      await insertRow(db, "media_objects", toSqliteRow("media_objects", { ...baseRows.media_objects!, byte_size: "9007199254740993" }));
      await expect(db.selectFrom("media_objects").select("byte_size").where("object_key", "=", "case/new-object").execute())
        .rejects.toThrow("SQLite integer in column byte_size exceeds the safe integer range.");
    });
  });

  // 已知差異 text-nul：PG text 拒絕 U+0000
  it("records that TEXT columns other than canonical_name store U+0000 but reads truncate at it", async () => {
    await inRollback(sqlite.db, async (db) => {
      await insertRow(db, "entities", toSqliteRow("entities", { ...baseRows.entities!, slug: "ab\u0000cd" }));
      const stored = await sql`select slug, hex(slug) as hex, length(slug) as length, slug = 'ab' as equal from entities where id = ${baseRows.entities!.id}`.execute(db);
      expect(stored.rows).toEqual([{ slug: "ab", hex: "6162006364", length: 2, equal: 0 }]);
      await insertRow(db, "entity_public_ids", toSqliteRow("entity_public_ids", { entity_id: parentIds.teamB, kind: "team", public_id: "\u0000" }));
      const publicId = await db.selectFrom("entity_public_ids").select("public_id").where("entity_id", "=", parentIds.teamB).executeTakeFirstOrThrow();
      expect(publicId.public_id).toBe("");
    });
  });

  // 已知差異 jsonb-text：PG jsonb 拒絕 \u0000 跳脫並移除重複鍵
  it("records that JSON columns accept escaped U+0000 and duplicate keys verbatim", async () => {
    for (const old_payload of ['{"a":"\\u0000"}', '{"a":1,"a":2}']) {
      expect(await runSqliteCase(sqlite.db, "fact_mutation_audits", { ...baseRows.fact_mutation_audits!, old_payload })).toBe("ok");
    }
  });

  it("records every known difference and SQLite-only index in ADR-0002", () => {
    const adr = readFileSync(new URL("../../../docs/aegis/adr/ADR-0002-docker-sqlite-self-hosted-deployment.md", import.meta.url), "utf8");
    const required = [...Object.keys(knownDifferences), ...Object.keys(sqliteOnly.indexes)];
    expect(required.filter((name) => !adr.includes(`\`${name}\``))).toEqual([]);
  });
});

describeSqlite("sqlite baseline migration", () => {
  let sqlite: TemporarySqlite;
  beforeEach(async () => { sqlite = await createTemporarySqlite(); });
  afterEach(async () => { await sqlite.destroy(); });

  it("leaves an empty database that passes integrity and foreign key checks without custom functions", () => {
    const raw = new DatabaseSync(sqlite.path, { readOnly: true });
    try {
      expect(raw.prepare("pragma integrity_check").all().map((row) => ({ ...row }))).toEqual([{ integrity_check: "ok" }]);
      expect(raw.prepare("pragma foreign_key_check").all()).toEqual([]);
      expect({ ...raw.prepare("pragma user_version").get() }).toEqual({ user_version: 1 });
    } finally {
      raw.close();
    }
  });

  it("applies the baseline once", async () => {
    expect(await migrateSqliteToLatest(sqlite.db)).toEqual([]);
    const fresh = createSqliteDb({ path: join(sqlite.directory, "fresh.sqlite"), mode: "writer" });
    try {
      expect(await migrateSqliteToLatest(fresh)).toEqual(["001_baseline"]);
    } finally {
      await fresh.destroy();
    }
  });

  it.each([
    ["a non-empty database without a schema version", "create table unrelated (x integer)", "Refusing to migrate a non-empty SQLite database"],
    ["a newer schema version", "pragma user_version = 2", "is newer than this build supports"],
  ])("refuses %s and leaves it unchanged", async (_name, setup, message) => {
    const path = join(sqlite.directory, `${message.length}.sqlite`);
    const raw = new DatabaseSync(path);
    raw.exec(setup);
    const schema = () => raw.prepare("select name from sqlite_schema order by name").all();
    const before = schema();
    const db = createSqliteDb({ path, mode: "writer" });
    try {
      await expect(migrateSqliteToLatest(db)).rejects.toThrow(message);
      expect(schema()).toEqual(before);
    } finally {
      await db.destroy();
      raw.close();
    }
  });
});
